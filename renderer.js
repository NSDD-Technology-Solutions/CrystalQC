'use strict';

const byId = id => document.getElementById(id);
const entries = new Map();
const sourceColor = '#62dfba';
const backgroundColor = '#9baeff';
const netColor = '#ffbb82';
const chartPadding = { left: 58, right: 18, top: 20, bottom: 41 };
const procedures = {
  psi: { title: 'PSI PERM cracked crystal checkout', version: 1, pages: 7 },
  rsi: { title: 'RSI RS-700 cracked crystal checkout', version: 3, pages: 6 },
};
let system;
let active;
let overviewScroll = 0;
let busy = false;
let editing = null;
let procedureKey;
let procedurePage = 1;
let spectrumBounds;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const utc = time => new Date(time).toISOString().slice(11, 19);
const feedback = message => { byId('feedback').textContent = message; };
const allForSystem = () => [...entries.values()].filter(entry => entry.data.system === system);
const keyFor = data => JSON.stringify([data.system, data.target]);
const percent = number => `${Number(number.toFixed(2))}%`;

function showProcedurePage() {
  const procedure = procedures[procedureKey];
  const number = `Page ${procedurePage} of ${procedure.pages}`;
  byId('procedure-page-number').textContent = number;
  byId('procedure-previous').disabled = procedurePage === 1;
  byId('procedure-next').disabled = procedurePage === procedure.pages;
  byId('procedure-page-scroll').scrollTop = 0;
  byId('procedure-error').hidden = true;
  const image = byId('procedure-page');
  const src = `procedures/${procedureKey}-${procedurePage}.png`;
  image.alt = `${procedure.title}, ${number.toLowerCase()}`;
  image.hidden = image.getAttribute('src') !== src || !image.complete || image.naturalWidth === 0;
  if (image.hidden) image.src = src;
}

for (const button of document.querySelectorAll('button[data-procedure]')) {
  button.addEventListener('click', () => {
    procedureKey = button.dataset.procedure;
    procedurePage = 1;
    const procedure = procedures[procedureKey];
    byId('procedure-title').textContent = procedure.title;
    byId('procedure-version').textContent = `Version ${procedure.version}`;
    showProcedurePage();
    byId('procedure-viewer').showModal();
  });
}
byId('procedure-previous').addEventListener('click', () => {
  if (procedurePage > 1) {
    procedurePage--;
    showProcedurePage();
  }
});
byId('procedure-next').addEventListener('click', () => {
  if (procedurePage < procedures[procedureKey].pages) {
    procedurePage++;
    showProcedurePage();
  }
});
byId('procedure-page').addEventListener('load', event => { event.currentTarget.hidden = false; });
byId('procedure-page').addEventListener('error', () => { byId('procedure-error').hidden = false; });

function hasScore(result) {
  return Boolean(result && Number.isFinite(result.score) && (result.peak !== null || result.deadTime !== null || result.warnings.length ||
    result.background?.some(line => Number.isFinite(line.measured)) || result.crystal?.status === 'evaluated'));
}

function completeChecks(result) {
  return result.peak !== null && result.deadTime !== null && result.crystal?.status === 'evaluated' &&
    result.background?.every(line => Number.isFinite(line.measured));
}

function renderSession(items) {
  const scored = items.filter(entry => hasScore(entry.assessment));
  const score = scored.length === items.length && items.length
    ? percent(scored.reduce((sum, entry) => sum + entry.assessment.score, 0) / scored.length) : 'Pending';
  byId('session-score').textContent = score;
  const coverage = `${scored.length} of ${items.length} scored`;
  const basis = scored.length && scored.every(entry => completeChecks(entry.assessment))
    ? 'Mean of crystal scores' : 'Mean of crystal scores · some checks incomplete';
  byId('session-progress').textContent = score === 'Pending' ? coverage : `${coverage} · ${basis}`;
}

function updateCrackey() {
  let tip = entries.size ? 'Select Next to review the imported detectors, or add another export.' : 'Drop a PSI or RSI export or open a saved session.';
  if (!byId('overview').hidden) {
    tip = 'Select a crystal or its score bar to review intervals, warnings, and spectra.';
  } else if (!byId('results').hidden && active) {
    if (editing) tip = 'Drag on the plot or choose the first and last recorded frames, then select Use interval.';
    else if (!active.choices.confirmed) tip = 'Review the source-on and source-off intervals. Confirm both to screen this crystal.';
    else if (active.assessment?.warnings.length) tip = 'Review this crystal’s warnings and open its spectrum to see the measured features.';
    else if (!active.assessment || !completeChecks(active.assessment)) tip = 'Review the checks that need more data before interpreting the score.';
    else tip = 'Review the remaining crystals, then save the session with its original exports.';
  }
  const message = byId('crackey-message');
  if (message.textContent !== tip) {
    message.textContent = tip;
    const icon = byId('crackey-toggle');
    icon.classList.remove('tip-changed');
    void icon.offsetWidth;
    icon.classList.add('tip-changed');
  }
}

function bestWindow(data, state) {
  return data.windows.reduce((best, window, i) =>
    window.state === state && (best === null || window.seconds > data.windows[best].seconds) ? i : best, null);
}

function remember(data, selection, manual = {}, assessment = null) {
  const defaults = { on: bestWindow(data, 'on'), off: bestWindow(data, 'off'), confirmed: false };
  const choices = selection ?? defaults;
  const autoPending = !choices.confirmed && choices.on !== null && choices.off !== null &&
    choices.on === defaults.on && choices.off === defaults.off;
  entries.set(keyFor(data), { data, choices, manual, assessment, autoPending });
}

function updateIntake() {
  const list = byId('loaded');
  list.replaceChildren();
  for (const [key, { data }] of entries) {
    const row = element('li');
    const remove = element('button', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', data.vendor === 'RSI' ? `Remove ${data.target} from ${data.system}` : `Remove ${data.name}`);
    remove.addEventListener('click', () => perform(async () => {
      await window.crystal.removeExport(data.system, data.target);
      entries.delete(key);
      updateIntake();
    }));
    row.append(element('span', `${data.system} · ${data.vendor === 'RSI' ? `${data.target} · ` : ''}${data.name}`), remove);
    list.append(row);
  }
  list.hidden = entries.size === 0;
  byId('next').disabled = entries.size === 0;
  updateCrackey();
}

async function perform(action) {
  if (busy) return;
  busy = true;
  feedback('');
  try {
    await action();
  } catch (error) {
    feedback(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''));
  } finally {
    busy = false;
  }
}

async function importFiles(files) {
  if (!files.length) return;
  await perform(async () => {
    feedback('Reading spectra…');
    const errors = [];
    for (const file of files) {
      try {
        if (file.size > 64 * 1024 * 1024) throw new Error('Export exceeds 64 MiB.');
        const updates = await window.crystal.importExport(file.name, new Uint8Array(await file.arrayBuffer()));
        updates.forEach(data => remember(data));
      } catch (error) {
        errors.push(`${file.name} — ${error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')}`);
      }
    }
    updateIntake();
    feedback(errors.join('\n'));
  });
}

function overviewRow(entry) {
  const { data, assessment } = entry;
  const scored = hasScore(assessment);
  const state = scored ? (entry.choices.confirmed ? 'Confirmed' : 'Automatic')
    : entry.autoPending ? 'Assessing…' : assessment ? 'Insufficient checkout data'
      : entry.choices.on === null || entry.choices.off === null ? 'Select checkout intervals' : 'Confirm intervals to score';
  const score = scored ? percent(assessment.score) : entry.autoPending ? '…' : 'NA';
  const button = element('button', undefined, 'overview-crystal');
  button.type = 'button';
  button.dataset.detector = keyFor(data);
  const warnings = assessment?.warnings.length ?? 0;
  button.setAttribute('aria-label', `${data.target}, ${score}, ${state}${warnings ? `, ${warnings} warning(s)` : ''}. View crystal details.`);
  const graphic = element('span', undefined, 'overview-crystal-log');
  graphic.setAttribute('aria-hidden', 'true');
  const label = element('span', undefined, 'overview-detector-label');
  label.append(element('strong', data.target), element('small', state));
  const indicator = element('span', undefined, 'overview-indicator');
  if ((!scored && !entry.autoPending) || assessment?.warnings.length) {
    const warning = element('span', '!', 'overview-warning');
    warning.setAttribute('aria-hidden', 'true');
    indicator.append(warning);
  }
  const bar = element('progress', undefined, 'overview-grade-bar');
  bar.max = 100;
  bar.value = scored ? assessment.score : 0;
  bar.setAttribute('aria-hidden', 'true');
  indicator.append(bar, element('strong', score, 'overview-grade'));
  button.append(graphic, label, indicator);
  button.addEventListener('click', () => openCrystal(entry));
  return button;
}

function renderOverview() {
  const focused = document.activeElement?.dataset.detector;
  const groups = new Map();
  for (const entry of entries.values()) {
    const group = groups.get(entry.data.system) ?? [];
    group.push(entry);
    groups.set(entry.data.system, group);
  }
  byId('overview-systems').replaceChildren(...Array.from(groups, ([id, group]) => {
    const section = element('section', undefined, 'overview-system');
    const label = group[0].data.vendor === 'PSI' ? `PSI · ${id}` : id;
    section.append(element('h2', `Detector system · ${label}`), ...group.map(overviewRow));
    return section;
  }));
  if (focused) [...byId('overview-systems').querySelectorAll('button')]
    .find(button => button.dataset.detector === focused)?.focus({ preventScroll: true });
}

function showOverview(restore = false) {
  if (!entries.size) return;
  byId('intake').hidden = true;
  byId('results').hidden = true;
  byId('overview').hidden = false;
  renderOverview();
  updateCrackey();
  window.scrollTo(0, restore ? overviewScroll : 0);
  const previous = restore && active && [...byId('overview-systems').querySelectorAll('button')]
    .find(button => button.dataset.detector === keyFor(active.data));
  (previous || byId('overview-title')).focus({ preventScroll: true });
}

async function assessOverview() {
  for (const entry of entries.values()) {
    if (!entry.autoPending) continue;
    try {
      const { system, target } = entry.data;
      const assessment = await window.crystal.assessConfirmed(system, target, { ...entry.choices });
      if (entry.autoPending) entry.assessment = assessment;
    } catch {
      // A failed evaluation leaves this crystal available for manual review.
    } finally {
      entry.autoPending = false;
    }
  }
  if (!byId('overview').hidden) renderOverview();
  else if (!byId('results').hidden && !editing) renderDetectors(active);
}

function openCrystal(entry) {
  overviewScroll = window.scrollY;
  system = entry.data.system;
  byId('overview').hidden = true;
  byId('results').hidden = false;
  byId('system').textContent = system;
  renderDetectors(entry);
  window.scrollTo(0, 0);
  byId('target').focus({ preventScroll: true });
}

function renderDetectors(selected) {
  if (selected !== active) {
    editing = null;
    byId('spectral-panel').hidden = true;
  }
  active = selected;
  const items = allForSystem();
  renderSession(items);
  const buttons = items.map(entry => {
    const button = element('button', undefined, 'detector');
    button.type = 'button';
    button.setAttribute('aria-pressed', String(entry === active));
    const graphic = element('span', undefined, 'detector-graphic');
    graphic.setAttribute('aria-hidden', 'true');
    const result = entry.assessment;
    const status = result ? !hasScore(result) ? 'Score unavailable' : result.warnings.length
      ? `${result.warnings.length} warning${result.warnings.length > 1 ? 's' : ''}`
      : completeChecks(result) ? 'No warnings' : 'Checks incomplete' : 'Review intervals';
    const label = element('span', undefined, 'detector-label');
    label.append(element('strong', entry.data.target), element('small', status));
    button.append(graphic, label);
    button.append(element('strong', hasScore(result) ? percent(result.score) : 'NA', 'detector-score'));
    if (!hasScore(result) || result?.warnings.length) {
      const alert = element('span', '!', 'detector-warning');
      alert.setAttribute('aria-hidden', 'true');
      graphic.append(alert);
    }
    button.addEventListener('click', () => renderDetectors(entry));
    return button;
  });
  byId('detectors').replaceChildren(...buttons);
  renderReview();
}

function currentWindow(state) {
  const { data, choices, manual } = active;
  const choice = choices[state];
  if (choice === null) return null;
  return Number.isInteger(choice) ? data.windows[choice] : manual[state];
}

function intervalText(item) {
  return `${utc(item.first)}–${utc(item.last)} · ${item.seconds} s`;
}

function selectWindows(state) {
  const { data, choices, manual } = active;
  const select = byId(state);
  select.replaceChildren(new Option('Select interval', ''));
  data.windows.forEach((item, index) => {
    if (item.state === state) select.add(new Option(intervalText(item), String(index)));
  });
  if (manual[state]) select.add(new Option(`Manual · ${intervalText(manual[state])}`, 'manual'));
  select.value = choices[state] === null ? '' : Number.isInteger(choices[state]) ? String(choices[state]) : 'manual';
}

function overlap(on, off) {
  return Boolean(on && off && on.start <= off.end && off.start <= on.end);
}

function renderReview() {
  const { data, choices } = active;
  byId('checkout-type').textContent = data.vendor === 'RSI' ? 'RSI RadAssist checkout' : 'PSI PERM checkout';
  byId('target').textContent = data.target;
  byId('filename').textContent = data.name;
  byId('timeline-caption').textContent = `${data.target} count rate near 662 keV`;
  byId('timeline').setAttribute('aria-label', `${data.target} count rate over time`);
  selectWindows('on');
  selectWindows('off');
  const on = currentWindow('on');
  const off = currentWindow('off');
  const intersects = overlap(on, off);
  byId('confirm').disabled = !on || !off || intersects || choices.confirmed || Boolean(editing);
  byId('confirm').textContent = choices.confirmed ? 'Intervals confirmed' : 'Confirm intervals';
  const notes = [];
  if (!on || !off) notes.push(data.vendor === 'RSI'
    ? 'Select the verified Cs-137 and background scans. Unclassified recordings are available in View spectrum.'
    : 'Choose a source-on interval and a clean source-off interval.');
  if (intersects) notes.push('Source-on and source-off intervals overlap. Adjust one before confirming.');
  if (on?.start === 0) notes.push('Source-on starts at the first recorded frame. The full interval may start earlier.');
  if (on?.end === data.timeline.length - 1) notes.push('Source-on ends at the last recorded frame. The full interval may end later.');
  byId('interval-note').textContent = notes.join(' ');
  for (const state of ['on', 'off']) {
    byId(`edit-${state}`).setAttribute('aria-expanded', String(editing?.state === state));
  }
  byId('manual-editor').hidden = !editing;
  byId('save').disabled = Boolean(editing);
  byId('timeline').classList.toggle('selecting', Boolean(editing));
  renderAssessment(active.assessment ?? on?.assessment, choices.confirmed);
  updateCrackey();
  plotTimeline();
}

function editInterval(state) {
  const window = currentWindow(state);
  editing = { state, start: window?.start ?? null, end: window?.end ?? null, anchor: null };
  byId('manual-title').textContent = state === 'on' ? 'Set source-on interval' : 'Set source-off interval';
  const { data } = active;
  const recordings = data.recordings ?? [];
  const recordingSelect = byId('manual-recording');
  recordingSelect.replaceChildren(new Option('Select recording', ''));
  recordings.forEach((recording, i) => {
    const start = data.frameTimes[recording.start];
    const end = data.frameTimes[recording.end];
    recordingSelect.add(new Option(`${recording.name} · ${utc(start)}–${utc(end)}`, String(i)));
  });
  byId('manual-recording-choice').hidden = !recordings.length;
  for (const edge of ['start', 'end']) {
    const select = byId(`manual-${edge}`);
    select.replaceChildren(new Option('Choose recorded frame', ''));
    active.data.timeline.forEach(([time], i) => {
      const iso = new Date(data.frameTimes?.[i] ?? time).toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '');
      select.add(new Option(data.frameTimes ? `${iso} · frame ${i + 1}` : iso, String(i)));
    });
  }
  updateManualDraft();
  renderReview();
  byId('manual-start').focus();
}

function updateManualDraft() {
  for (const edge of ['start', 'end']) byId(`manual-${edge}`).value = editing[edge] ?? '';
  const recording = active.data.recordings?.findIndex(item => item.start === editing.start && item.end === editing.end) ?? -1;
  byId('manual-recording').value = recording < 0 ? '' : String(recording);
  const complete = editing.start !== null && editing.end !== null;
  const ordered = complete && editing.start <= editing.end;
  byId('apply-manual').disabled = !ordered;
  byId('manual-message').textContent = complete && !ordered ? 'The last frame must follow or match the first frame.' : '';
  plotTimeline();
}

function frameAtPointer(event) {
  const bounds = byId('timeline').getBoundingClientRect();
  const relative = (event.clientX - bounds.left - chartPadding.left) /
    (bounds.width - chartPadding.left - chartPadding.right);
  const rows = active.data.timeline;
  const start = rows[0][0];
  const end = rows.at(-1)[0];
  const time = start + Math.min(1, Math.max(0, relative)) * (end - start);
  return rows.reduce((nearest, row, i) => Math.abs(row[0] - time) < Math.abs(rows[nearest][0] - time) ? i : nearest, 0);
}

function renderAssessment(result, confirmed) {
  const assessment = byId('assessment');
  const detector = keyFor(active.data);
  const keepDetailsOpen = assessment.dataset.detector === detector && Boolean(assessment.querySelector('details')?.open);
  assessment.dataset.detector = detector;
  assessment.replaceChildren();
  updateSpectrumOptions(result);
  if (!result) return;
  const paired = Boolean(result.background && result.crystal);
  assessment.append(element('h3', confirmed ? `${active.data.vendor} screening results`
    : paired ? 'Automatic screening results' : 'Preliminary source-on checks'));
  const peak = result.peak === null ? 'unavailable' : `${result.peak.toFixed(1)} keV`;
  const dead = result.deadTime === null ? 'unavailable' : `${result.deadTime.toFixed(1)}%`;
  assessment.append(element('p', `Cs-137 peak ${peak}  ·  Dead time ${dead}`, 'check-metrics'));
  if (paired && hasScore(result)) {
    assessment.append(element('strong', `${percent(result.score)} for evaluated checks`));
  } else if (paired) {
    assessment.append(element('strong', 'Grade NA'));
  }
  if (result.warnings.length) {
    const list = element('ul', undefined, 'check-warnings');
    result.warnings.forEach(warning => list.append(element('li', warning.message)));
    assessment.append(list);
  }
  if (!paired && !confirmed) {
    assessment.append(element('p', 'Confirm both intervals to screen the background and look for possible crystal damage.'));
  } else if (paired) {
    const details = element('details', undefined, 'check-details');
    details.open = keepDetailsOpen;
    details.append(element('summary', 'Check details'), element('h4', 'Background peak positions'));
    const lines = element('ul', undefined, 'background-lines');
    const status = {
      'in-range': 'within tolerance', shifted: 'outside tolerance', unresolved: 'insufficient signal to resolve',
      unavailable: 'unavailable for this interval', 'out-of-range': 'outside usable energy range',
    };
    for (const line of result.background) {
      const measured = Number.isFinite(line.measured) ? ` · measured ${line.measured.toFixed(1)} keV` : '';
      lines.append(element('li', `${line.name} · expected ${line.energy} keV${measured} · ±${line.tolerance}% tolerance · ${status[line.status]}`));
    }
    details.append(lines, element('h4', 'Crystal-damage screening'));
    let message = 'No unexpected spectral features met the screening criteria.';
    if (result.crystal.status === 'unavailable') message = result.crystal.reason;
    else if (result.crystal.warnings.length) message = 'Review the spectral warnings above. The spectrum alone cannot establish physical damage.';
    details.append(element('p', message));
    const evaluated = result.crystal.features;
    if (evaluated && Object.values(evaluated).some(Boolean)) {
      const features = element('ul', undefined, 'background-lines');
      const names = { low: 'Lower-energy feature', high: 'Higher-energy feature', sumPeak: 'Near double energy' };
      for (const [key, candidate] of Object.entries(evaluated)) {
        if (candidate) features.append(element('li', `${names[key]} · ${candidate.energy.toFixed(1)} keV · SNR ${candidate.snr.toFixed(1)}`));
      }
      details.append(features);
    }
    if (result.crystal.status === 'unavailable') assessment.append(element('p', message, 'check-unavailable'));
    assessment.append(details);
  }
  plotSpectrum();
}

function yAxis(lines, settings) {
  let low = settings.log ? Infinity : 0;
  let high = settings.log ? 0 : 1;
  for (const { points } of lines) {
    for (const [, rate] of points) {
      if (!Number.isFinite(rate) || (settings.log && rate <= 0)) continue;
      if (settings.log || settings.signed) low = Math.min(low, rate);
      high = Math.max(high, rate);
    }
  }
  if (!settings.log) {
    const min = low * 1.08;
    const max = high * 1.08;
    return {
      min, max, transform: value => value,
      ticks: Array.from({ length: 5 }, (_, i) => min + (max - min) * i / 4),
    };
  }
  const min = Math.floor(Math.log10(low));
  const max = Math.max(min + 1, Math.ceil(Math.log10(high)));
  const step = Math.ceil((max - min) / 5);
  const exponents = [];
  for (let i = min; i < max; i += step) exponents.push(i);
  exponents.push(max);
  return { min, max, transform: Math.log10, ticks: exponents.map(exponent => 10 ** exponent) };
}

function chart(canvas, lines, settings) {
  if (!canvas.clientWidth || !lines[0]?.points.length) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = window.devicePixelRatio;
  canvas.width = width * ratio;
  canvas.height = height * ratio;
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const box = {
    left: chartPadding.left, right: width - chartPadding.right,
    top: chartPadding.top, bottom: height - chartPadding.bottom,
  };
  const first = lines[0].points[0][0];
  const last = lines[0].points.at(-1)[0];
  const axis = yAxis(lines, settings);
  const theme = getComputedStyle(canvas);
  const chartText = theme.getPropertyValue('--chart-text').trim();
  const gridColor = theme.getPropertyValue('--chart-grid').trim();
  const px = x => box.left + (x - first) / (last - first || 1) * (box.right - box.left);
  const py = y => box.bottom - (axis.transform(y) - axis.min) / (axis.max - axis.min) * (box.bottom - box.top);
  ctx.font = `11px ${theme.fontFamily}`;
  ctx.fillStyle = chartText;
  ctx.fillText(settings.y, 8, 12);
  for (const band of settings.bands ?? []) {
    ctx.fillStyle = band.color;
    ctx.fillRect(px(band.first), box.top, Math.max(2, px(band.last) - px(band.first)), box.bottom - box.top);
  }
  for (const y of axis.ticks) {
    ctx.strokeStyle = gridColor;
    ctx.beginPath();
    ctx.moveTo(box.left, py(y));
    ctx.lineTo(box.right, py(y));
    ctx.stroke();
    ctx.fillStyle = chartText;
    ctx.textAlign = 'right';
    ctx.fillText(settings.yLabel?.(y) ?? Math.round(y).toLocaleString(), box.left - 7, py(y) + 4);
  }
  if (!settings.log && axis.min < 0) {
    ctx.strokeStyle = theme.getPropertyValue('--chart-zero').trim();
    ctx.beginPath();
    ctx.moveTo(box.left, py(0));
    ctx.lineTo(box.right, py(0));
    ctx.stroke();
  }
  for (let i = 0; i <= 4; i++) {
    const x = first + (last - first) * i / 4;
    ctx.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center';
    ctx.fillText(settings.label(x), px(x), box.bottom + 17);
  }
  ctx.textAlign = 'center';
  ctx.fillText(settings.x, (box.left + box.right) / 2, height - 5);
  for (const line of lines) {
    ctx.beginPath();
    ctx.strokeStyle = line.color;
    ctx.lineWidth = 1.6;
    const canPlot = value => Number.isFinite(value) && (!settings.log || value > 0);
    const isolated = [];
    for (const [i, [x, y]] of line.points.entries()) {
      if (!canPlot(y)) continue;
      if (canPlot(line.points[i - 1]?.[1])) {
        ctx.lineTo(px(x), py(y));
      } else {
        ctx.moveTo(px(x), py(y));
        if (!canPlot(line.points[i + 1]?.[1])) isolated.push([px(x), py(y)]);
      }
    }
    ctx.stroke();
    ctx.fillStyle = line.color;
    for (const [x, y] of isolated) ctx.fillRect(x - 1, y - 1, 2, 2);
  }
  return { ...box, xMin: first, xMax: last };
}

function plotTimeline() {
  if (!active || byId('results').hidden) return;
  const { data } = active;
  const canvas = byId('timeline');
  const shades = getComputedStyle(canvas);
  const column = data.detectorIds.indexOf(data.target) + 1;
  const boundaries = new Set(data.recordings?.map(recording => recording.start));
  const points = data.timeline.flatMap(([time, ...rates], i) => {
    const point = [time, rates[column - 1]];
    return i && boundaries.has(i) ? [[time, null], point] : [point];
  });
  const line = { color: sourceColor, points };
  const bands = ['on', 'off'].filter(state => editing?.state !== state).map(currentWindow).filter(Boolean)
    .map(interval => ({
      first: data.timeline[interval.start][0], last: data.timeline[interval.end][0],
      color: shades.getPropertyValue(interval.state === 'on' ? '--foreground-shade' : '--background-shade').trim(),
    }));
  const draftVisible = Boolean(editing && editing.start !== null && editing.end !== null && editing.start <= editing.end);
  byId('timeline-draft-key').hidden = !draftVisible;
  if (draftVisible) {
    byId('timeline-draft-label').textContent = editing.state === 'on' ? 'Draft foreground' : 'Draft background';
    bands.push({
      first: data.timeline[editing.start][0], last: data.timeline[editing.end][0],
      color: shades.getPropertyValue('--draft-shade').trim(),
    });
  }
  chart(canvas, [line], { bands, x: 'Time (UTC)', y: 'counts/s', label: utc });
}

const spectrumTypes = {
  on: { label: 'Source-on', color: sourceColor, points: result => result?.spectrum },
  off: { label: 'Source-off', color: backgroundColor, points: result => result?.backgroundSpectrum },
  net: { label: 'Background-subtracted', color: netColor, points: result => result?.crystal?.spectrum },
  recording: { label: 'Recording preview', color: sourceColor, points: (_result, data) => data.previewSpectrum },
};

function updateSpectrumOptions(result) {
  const select = byId('spectrum-kind');
  const selected = select.value;
  const options = Object.entries(spectrumTypes).filter(([, type]) => type.points(result, active.data));
  select.replaceChildren(...options.map(([key, type]) => new Option(type.label, key)));
  if (options.some(([key]) => key === selected)) select.value = selected;
  if (!options.length) byId('spectral-panel').hidden = true;
  const button = byId('show-spectrum');
  const expanded = !byId('spectral-panel').hidden;
  button.disabled = !options.length;
  button.textContent = expanded ? 'Hide spectrum' : 'View spectrum';
  button.setAttribute('aria-expanded', String(expanded));
}

function plotSpectrum() {
  spectrumBounds = undefined;
  byId('spectrum-cursor').hidden = true;
  if (!active || byId('spectral-panel').hidden) return;
  const result = active.assessment ?? currentWindow('on')?.assessment;
  const kind = byId('spectrum-kind').value;
  const type = spectrumTypes[kind];
  const points = type?.points(result, active.data);
  if (!points) return;
  const log = document.querySelector('input[name="spectrum-scale"]:checked').value === 'log';
  const canvas = byId('spectrum');
  canvas.setAttribute('aria-label', `${active.data.target} ${type.label} count rate versus energy, ${log ? 'logarithmic' : 'linear'} Y-axis`);
  const hasPositive = points.some(([, rate]) => Number.isFinite(rate) && rate > 0);
  const hasNonPositive = points.some(([, rate]) => rate <= 0);
  const note = byId('spectrum-scale-note');
  note.hidden = !log || (hasPositive && !hasNonPositive);
  note.textContent = hasPositive ? 'Log scale shows positive bins only. Switch to Linear to see every bin.'
    : 'This spectrum has no positive bins to display on a log scale. Switch to Linear to view it.';
  canvas.hidden = log && !hasPositive;
  if (canvas.hidden) return;
  spectrumBounds = chart(canvas, [{ points, color: type.color }], {
    x: 'Energy (keV)', y: log ? 'counts/s per channel (log₁₀)' : 'counts/s per channel',
    yLabel: y => y !== 0 && (Math.abs(y) < 0.001 || Math.abs(y) >= 1e6)
      ? y.toExponential(1) : y.toLocaleString(undefined, { maximumSignificantDigits: 3 }),
    label: x => Math.round(x).toLocaleString(), signed: kind === 'net', log,
  });
}

const spectrumCanvas = byId('spectrum');
const spectrumCursor = byId('spectrum-cursor');
const spectrumEnergy = byId('spectrum-cursor-energy');

spectrumCanvas.addEventListener('pointermove', event => {
  if (!spectrumBounds) return;
  const { left, top, right, bottom, xMin, xMax } = spectrumBounds;
  const bounds = spectrumCanvas.getBoundingClientRect();
  const x = event.clientX - bounds.left;
  const y = event.clientY - bounds.top;
  if (x < left || x > right || y < top || y > bottom) {
    spectrumCursor.hidden = true;
    return;
  }
  const energy = xMin + (xMax - xMin) * (x - left) / (right - left);
  spectrumEnergy.textContent = `${energy.toLocaleString(undefined, { maximumFractionDigits: 1 })} keV`;
  spectrumCursor.style.setProperty('--cursor-x', `${x}px`);
  spectrumCursor.style.setProperty('--cursor-top', `${top}px`);
  spectrumCursor.style.setProperty('--cursor-height', `${bottom - top}px`);
  spectrumCursor.hidden = false;
  const halfLabel = spectrumEnergy.offsetWidth / 2;
  spectrumEnergy.style.left = `${Math.min(right - halfLabel, Math.max(left + halfLabel, x))}px`;
});
spectrumCanvas.addEventListener('pointerleave', () => { spectrumCursor.hidden = true; });

const drop = byId('drop');
drop.addEventListener('click', () => byId('files').click());
drop.addEventListener('dragover', event => { event.preventDefault(); drop.classList.add('dragging'); });
drop.addEventListener('dragleave', () => drop.classList.remove('dragging'));
drop.addEventListener('drop', event => {
  event.preventDefault();
  drop.classList.remove('dragging');
  importFiles([...event.dataTransfer.files]);
});
document.addEventListener('dragover', event => event.preventDefault());
document.addEventListener('drop', event => event.preventDefault());
byId('files').addEventListener('change', event => {
  importFiles([...event.target.files]);
  event.target.value = '';
});
byId('next').addEventListener('click', () => perform(async () => {
  showOverview();
  await assessOverview();
}));
byId('back').addEventListener('click', () => {
  editing = null;
  feedback('');
  showOverview(true);
});
byId('manage-exports').addEventListener('click', () => {
  byId('overview').hidden = true;
  byId('intake').hidden = false;
  feedback('');
  updateCrackey();
  window.scrollTo(0, 0);
  byId('drop').focus({ preventScroll: true });
});
for (const state of ['on', 'off']) {
  byId(`edit-${state}`).addEventListener('click', () => editInterval(state));
  byId(state).addEventListener('change', event => {
    const choice = event.target.value;
    const manual = active.manual[state];
    active.choices[state] = choice === '' ? null : choice === 'manual' ? { start: manual.start, end: manual.end } : Number(choice);
    active.choices.confirmed = false;
    active.assessment = null;
    active.autoPending = false;
    editing = null;
    renderDetectors(active);
  });
}
for (const edge of ['start', 'end']) {
  byId(`manual-${edge}`).addEventListener('change', event => {
    editing[edge] = event.target.value === '' ? null : Number(event.target.value);
    updateManualDraft();
  });
}
byId('manual-recording').addEventListener('change', event => {
  if (event.target.value === '') return;
  const recording = active.data.recordings[Number(event.target.value)];
  editing.start = recording.start;
  editing.end = recording.end;
  updateManualDraft();
});
const timeline = byId('timeline');
timeline.addEventListener('pointerdown', event => {
  if (!editing || event.button !== 0 || busy) return;
  editing.anchor = frameAtPointer(event);
  editing.start = editing.anchor;
  editing.end = editing.anchor;
  timeline.setPointerCapture(event.pointerId);
  updateManualDraft();
});
function stretchDraft(event) {
  if (!editing || editing.anchor === null) return;
  const frame = frameAtPointer(event);
  editing.start = Math.min(frame, editing.anchor);
  editing.end = Math.max(frame, editing.anchor);
  updateManualDraft();
}
timeline.addEventListener('pointermove', stretchDraft);
timeline.addEventListener('pointerup', event => {
  stretchDraft(event);
  if (editing) editing.anchor = null;
});
timeline.addEventListener('lostpointercapture', () => { if (editing) editing.anchor = null; });
byId('cancel-manual').addEventListener('click', () => {
  const state = editing.state;
  editing = null;
  renderReview();
  byId(`edit-${state}`).focus();
});
byId('apply-manual').addEventListener('click', () => perform(async () => {
  const entry = active;
  const draft = editing;
  const { state, start, end } = draft;
  let windowReview;
  try {
    windowReview = await window.crystal.reviewInterval(entry.data.system, entry.data.target, state, { start, end });
  } catch (error) {
    if (editing === draft) byId('manual-message').textContent = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
    return;
  }
  if (editing !== draft || active !== entry) return;
  entry.choices[state] = { start, end };
  entry.manual[state] = windowReview;
  entry.choices.confirmed = false;
  entry.assessment = null;
  entry.autoPending = false;
  editing = null;
  renderDetectors(entry);
  byId(`edit-${state}`).focus();
}));
byId('confirm').addEventListener('click', () => perform(async () => {
  const entry = active;
  const choices = { ...entry.choices };
  const result = await window.crystal.assessConfirmed(entry.data.system, entry.data.target, choices);
  if (entry.choices.on !== choices.on || entry.choices.off !== choices.off) return;
  entry.assessment = result;
  entry.choices.confirmed = true;
  entry.autoPending = false;
  if (active === entry && !byId('results').hidden) renderDetectors(entry);
}));
byId('open').addEventListener('click', () => perform(async () => {
  const saved = await window.crystal.openSession();
  if (!saved) return;
  saved.forEach(entry => remember(entry.data, entry.selection, entry.manual, entry.assessment));
  updateIntake();
  showOverview();
  await assessOverview();
}));
byId('save').addEventListener('click', () => perform(async () => {
  const choices = Object.fromEntries(allForSystem().map(entry => [entry.data.target, entry.choices]));
  const saved = await window.crystal.saveSession(system, choices);
  if (saved) feedback(`Saved ${saved}`);
}));
byId('show-spectrum').addEventListener('click', () => {
  const panel = byId('spectral-panel');
  panel.hidden = !panel.hidden;
  updateSpectrumOptions(active.assessment ?? currentWindow('on')?.assessment);
  if (!panel.hidden) {
    plotSpectrum();
    panel.scrollIntoView({ block: 'nearest' });
  }
});
byId('spectrum-kind').addEventListener('change', plotSpectrum);
document.querySelector('.scale-choice').addEventListener('change', plotSpectrum);
byId('crackey-toggle').addEventListener('click', event => {
  const tip = byId('crackey-tip');
  tip.hidden = !tip.hidden;
  event.currentTarget.setAttribute('aria-expanded', String(!tip.hidden));
});
updateCrackey();
window.addEventListener('resize', () => { plotTimeline(); plotSpectrum(); });
