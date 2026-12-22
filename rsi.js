'use strict';

const { SaxesParser } = require('saxes');
const { readXml, children, child, value, seconds, decode, energyGrid, bandRate, continuousFrames } = require('./psi');

const legacyNamespace = 'http://physics.nist.gov/Divisions/Div846/Gp4/ANSIN4242/2005/ANSIN4242';

function n42Vendor(xml) {
  const parser = new SaxesParser({ xmlns: true });
  const rootFound = Symbol('N42 root identified');
  let vendor;
  parser.on('doctype', () => { throw new Error('XML document types are unsupported.'); });
  parser.on('opentag', tag => {
    if (tag.local === 'N42InstrumentData' && tag.uri === legacyNamespace) vendor = 'RSI';
    if (tag.local === 'RadInstrumentData' && tag.uri === 'http://physics.nist.gov/N42/2011/N42') vendor = 'PSI';
    throw rootFound;
  });
  try { parser.write(xml).close(); } catch (error) { if (error !== rootFound) throw error; }
  if (!vendor) throw new Error('Expected a supported PSI or RadAssist RSI N42 export.');
  return vendor;
}

function scanRole(label) {
  switch (label.toLowerCase()) {
    case 'background': return 'off';
    case 'foreground': return 'on';
    default: return null;
  }
}

function groupFrames(rows, keyForRow, connected) {
  const groups = [];
  rows.forEach((row, i) => {
    const key = keyForRow(row);
    const group = groups.at(-1);
    if (group && group.key === key && connected(rows[i - 1], row)) group.end = i;
    else groups.push({ key, start: i, end: i });
  });
  return groups;
}

function organizeRun(run, rows) {
  const connected = (previous, row) => continuousFrames('RSI', previous, row);
  const recordings = groupFrames(rows, row => row.recording, connected).map(group => ({
    name: group.key.name, start: group.start, end: group.end,
  }));
  const windows = groupFrames(rows, row => scanRole(row.label), connected)
    .filter(group => group.key !== null)
    .map(group => ({ state: group.key, start: group.start, end: group.end }));
  return { ...run, rows, windows, recordings };
}

function fullResolution(spectra) {
  // RadAssist writes a separate 256-channel compressed-calibration view of
  // the same measurement. Use the 1,024-channel version exactly once.
  const linear = spectra.filter(node => node.attrs.CalibrationIDs?.split(/\s+/).includes('LinEnCal'));
  const candidates = (linear.length ? linear : spectra.filter(node =>
    !node.attrs.CalibrationIDs?.split(/\s+/).includes('CmpEnCal')))
    .map(node => ({ node, counts: decode(child(node, 'ChannelData'), linear.length ? 1024 : null) }))
    .filter(({ counts }) => counts.length === 1024);
  if (candidates.length !== 1) throw new Error('Expected exactly one 1,024-channel RSI gamma spectrum per detector frame.');
  return candidates[0];
}

function parseRsi(name, xml) {
  const recording = { name };
  const detectors = new Map();
  const calibrations = new Map();
  let model;
  let system;
  let ordinal = 0;
  readXml(xml, (root, node) => {
    if (root.name !== 'N42InstrumentData' || root.uri !== legacyNamespace) {
      throw new Error('Expected a legacy RSI RadAssist N42 export.');
    }
    if (node.uri !== root.uri) return;
    if (node.name === 'Calibration' && node.attrs.Type === 'Energy' && /^kev$/i.test(node.attrs.EnergyUnits ?? '') &&
        child(node, 'Equation')?.attrs.Model === 'Polynomial') {
      if (calibrations.has(node.attrs.ID)) throw new Error('Duplicate RSI energy calibration identifier.');
      calibrations.set(node.attrs.ID, energyGrid(value(child(node, 'Equation'), 'Coefficients')));
    }
    if (node.name !== 'Measurement') return;
    const info = child(node, 'InstrumentInformation');
    const instrument = value(info, 'InstrumentID');
    const instrumentModel = value(info, 'InstrumentModel');
    if (!/^Radiation Solutions? Inc\.?$/i.test(value(info, 'Manufacturer')) || !instrument || !instrumentModel) {
      throw new Error('Missing RSI instrument identity.');
    }
    if (system && (model !== instrumentModel || system !== instrument)) {
      throw new Error('An RSI export must contain one instrument.');
    }
    system = instrument;
    model = instrumentModel;
    const data = child(node, 'DetectorData');
    const stamp = value(data, 'StartTime') || value(node, 'StartTime');
    const time = Date.parse(stamp);
    if (!Number.isFinite(time) || !/(?:Z|[+-]\d\d:\d\d)$/.test(stamp)) {
      throw new Error('RSI measurement time must include a valid time zone.');
    }
    const seen = new Set();
    for (const detector of children(data, 'DetectorMeasurement')) {
      if (detector.attrs.DetectorType !== 'Gamma') continue;
      const measurement = child(detector, 'SpectrumMeasurement');
      if (value(measurement, 'SpectrumAvailable') === 'false') continue;
      const target = detector.attrs.Detector;
      if (!target || seen.has(target)) throw new Error('Missing or repeated RSI gamma detector identifier.');
      seen.add(target);
      const { node: spectrum, counts } = fullResolution(children(measurement, 'Spectrum'));
      const real = seconds(value(spectrum, 'RealTime') || value(data, 'SampleRealTime'));
      if (!(real > 0)) throw new Error('RSI spectrum is missing a positive real time.');
      const live = seconds(value(spectrum, 'LiveTime'));
      const label = value(spectrum, 'SourceType');
      const cal = spectrum.attrs.CalibrationIDs ?? '';
      const bins = counts.some(count => count > 0xffffffff) ? Float64Array.from(counts) : Uint32Array.from(counts);
      const rows = detectors.get(target) ?? [];
      rows.push({ time, real, label, recording, ordinal, spectra: { [target]: { live, cal, counts: bins } } });
      detectors.set(target, rows);
    }
    ordinal++;
  });
  if (!detectors.size) throw new Error('No RSI gamma spectra were found.');
  if (detectors.size > 8) throw new Error('A system session can contain up to eight detector channels.');
  return Array.from(detectors, ([target, rows]) => {
    rows.sort((a, b) => a.time - b.time || a.ordinal - b.ordinal);
    for (const row of rows) {
      const spectrum = row.spectra[target];
      const grids = spectrum.cal.split(/\s+/).map(key => calibrations.get(key)).filter(Boolean);
      if (grids.length !== 1) throw new Error(`Missing or ambiguous energy calibration for RSI detector ${target}.`);
      spectrum.energies = grids[0];
      spectrum.rate = bandRate(spectrum.energies, spectrum.counts, row.real);
    }
    return organizeRun({
      vendor: 'RSI', system: `RSI ${model} ${system}`, name, target, detectorIds: [target],
    }, rows);
  });
}

function mergeRsi(previous, next) {
  if (previous.vendor !== 'RSI' || previous.system !== next.system || previous.target !== next.target) {
    throw new Error('RSI scans must match the instrument and detector ID.');
  }
  const rows = [...previous.rows, ...next.rows].sort((a, b) => a.time - b.time);
  const names = [...new Set(rows.map(row => row.recording.name))];
  return organizeRun({ ...previous, name: names.join(' · ') }, rows);
}

module.exports = { n42Vendor, parseRsi, mergeRsi };
