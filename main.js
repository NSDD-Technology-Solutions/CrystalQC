'use strict';

const { app, BrowserWindow, dialog, ipcMain, session } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { parsePsi, review, reviewWindow, intervalsOverlap, assessConfirmed } = require('./psi');
const { n42Vendor, parseRsi, mergeRsi } = require('./rsi');

const fileLimit = 64 * 1024 * 1024;
const systemBytesLimit = 256 * 1024 * 1024;
const systemFilesLimit = 24;
const sessionLimit = 350 * 1024 * 1024;
const systems = new Map();
const sessionFilter = [{ name: 'CrystalQC session', extensions: ['crystalqc'] }];

function parseFile(name, bytes) {
  if (typeof name !== 'string' || !/\.(n42|xml)$/i.test(name) || !bytes.length || bytes.length > fileLimit) {
    throw new Error('Choose a .N42 or .XML export up to 64 MiB.');
  }
  const bom = bytes.subarray(0, 2).toString('hex');
  const encoding = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const runs = n42Vendor(xml) === 'RSI' ? parseRsi(name, xml) : [parsePsi(name, xml)];
  return { runs, source: { name, bytes } };
}

function joinExport(previous, run, source) {
  if (previous && run.vendor !== 'RSI') {
    throw new Error(`${run.target} is already loaded. Remove that export before replacing it.`);
  }
  const combined = previous ? mergeRsi(previous.run, run) : run;
  return { run: combined, data: review(combined), sources: [...(previous?.sources ?? []), source] };
}

const originalFiles = exports => [...new Set([...exports.values()].flatMap(entry => entry.sources))];

function addExport({ runs, source }, map = systems) {
  const system = runs[0].system;
  const exports = new Map(map.get(system));
  const existing = originalFiles(exports);
  if (runs[0].vendor === 'RSI' && existing.some(file => file.bytes.equals(source.bytes))) {
    throw new Error('This recording is already loaded.');
  }
  if (existing.length >= systemFilesLimit || existing.reduce((size, file) => size + file.bytes.length, source.bytes.length) > systemBytesLimit) {
    throw new Error('A system session can hold up to 24 recordings and 256 MiB of source files.');
  }
  const updates = [];
  for (const run of runs) {
    const entry = joinExport(exports.get(run.target), run, source);
    exports.set(run.target, entry);
    updates.push(entry);
  }
  if (exports.size > 8) throw new Error('A system session can contain up to eight detector entries.');
  map.set(system, exports);
  return updates;
}

function restoreChoices(entry, choices = {}) {
  const selections = {};
  const manual = {};
  const windows = {};
  for (const state of ['on', 'off']) {
    const value = choices[state] ?? null;
    windows[state] = reviewWindow(entry.run, state, value);
    if (value && typeof value === 'object') {
      selections[state] = { start: windows[state].start, end: windows[state].end };
      manual[state] = windows[state];
    } else {
      selections[state] = value;
    }
  }
  selections.confirmed = Boolean(choices.confirmed && windows.on && windows.off &&
    !intervalsOverlap(windows.on, windows.off));
  return { selection: selections, manual, windows };
}

ipcMain.handle('import-export', (_event, name, content) => {
  return addExport(parseFile(name, Buffer.from(content))).map(entry => entry.data);
});

ipcMain.handle('remove-export', (_event, system, target) => {
  const exports = systems.get(system);
  exports?.delete(target);
  if (!exports?.size) systems.delete(system);
});

ipcMain.handle('review-interval', (_event, system, target, state, range) => {
  const entry = systems.get(system)?.get(target);
  if (!entry) throw new Error('This export is no longer loaded.');
  return reviewWindow(entry.run, state, range);
});

ipcMain.handle('assess-confirmed', (_event, system, target, choices) => {
  const entry = systems.get(system)?.get(target);
  if (!entry) throw new Error('This export is no longer loaded.');
  const { windows } = restoreChoices(entry, choices);
  return assessConfirmed(entry.run, windows.on, windows.off);
});

ipcMain.handle('save-session', async (_event, system, choices) => {
  const exports = systems.get(system);
  if (!exports?.size) throw new Error('Load at least one export first.');
  const originals = originalFiles(exports);
  const files = originals.map(source => ({ name: source.name, content: source.bytes.toString('base64') }));
  const crystals = [...exports.values()].map(entry => {
    const { selection } = restoreChoices(entry, choices[entry.data.target]);
    return {
      target: entry.data.target, sources: entry.sources.map(source => originals.indexOf(source)),
      selection,
    };
  });
  const result = await dialog.showSaveDialog({ defaultPath: `CrystalQC-${system}.crystalqc`, filters: sessionFilter });
  if (result.canceled) return null;
  const temporary = `${result.filePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ version: 3, files, crystals }), { flag: 'wx' });
    await fs.rename(temporary, result.filePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return path.basename(result.filePath);
});

ipcMain.handle('open-session', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openFile'], filters: sessionFilter });
  if (result.canceled) return null;
  const file = result.filePaths[0];
  if ((await fs.stat(file)).size > sessionLimit) throw new Error('Session file is too large.');
  const { version, files, crystals } = JSON.parse(await fs.readFile(file, 'utf8'));
  if (![1, 2, 3].includes(version) || !Array.isArray(files) || files.length < 1 ||
      files.length > (version === 3 ? systemFilesLimit : 8)) {
    throw new Error('Unsupported CrystalQC session format.');
  }
  const restored = new Map();
  const parsed = files.map(record => {
    if (typeof record?.content !== 'string') throw new Error('Session export data is missing.');
    return parseFile(record.name, Buffer.from(record.content, 'base64'));
  });
  if (parsed.reduce((size, item) => size + item.source.bytes.length, 0) > systemBytesLimit) {
    throw new Error('The original recordings in this session exceed 256 MiB.');
  }
  const resultFor = (entry, choices) => {
    const { selection, manual, windows } = restoreChoices(entry, choices);
    const assessment = selection.confirmed ? assessConfirmed(entry.run, windows.on, windows.off) : null;
    return { data: entry.data, selection, manual, assessment };
  };
  let resultEntries;
  if (version === 3) {
    if (!Array.isArray(crystals) || !crystals.length || crystals.length > 8) throw new Error('Invalid session detector list.');
    resultEntries = crystals.map(record => {
      if (!Array.isArray(record?.sources) || !record.sources.length || new Set(record.sources).size !== record.sources.length) {
        throw new Error('Invalid detector recording list.');
      }
      let entry;
      for (const index of record.sources) {
        const item = Number.isInteger(index) ? parsed[index] : null;
        const run = item?.runs.find(candidate => candidate.target === record.target);
        if (!run) throw new Error('The session recording does not contain its assigned detector.');
        entry = joinExport(entry, run, item.source);
      }
      const exports = restored.get(entry.data.system) ?? new Map();
      if (exports.has(record.target)) throw new Error('Duplicate session detector.');
      exports.set(record.target, entry);
      restored.set(entry.data.system, exports);
      return resultFor(entry, record.selection);
    });
  } else {
    resultEntries = parsed.map((item, index) => {
      if (item.runs[0].vendor !== 'PSI') throw new Error('Unsupported legacy session format.');
      return resultFor(addExport(item, restored)[0], files[index].selection);
    });
  }
  if (restored.size !== 1) throw new Error('A session must contain exactly one system.');
  const [system, entries] = restored.entries().next().value;
  if (systems.has(system)) throw new Error('Remove the currently loaded exports for this system before reopening its saved session.');
  systems.set(system, entries);
  return resultEntries;
});

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  const window = new BrowserWindow({
    width: 1180, height: 820, minWidth: 720, minHeight: 600,
    autoHideMenuBar: true, backgroundColor: '#121315',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.loadFile(path.join(__dirname, 'index.html'));
});
app.on('window-all-closed', () => app.quit());
