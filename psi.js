'use strict';

const { SaxesParser } = require('saxes');
const { checkBackground, checkCrystal } = require('./psi-checks');

const namespace = 'http://physics.nist.gov/N42/2011/N42';
const channels = 1024;
const cesium = 662;

function readXml(xml, consumeRootChild) {
  const parser = new SaxesParser({ xmlns: true });
  const document = { children: [] };
  const stack = [document];
  parser.on('doctype', () => { throw new Error('XML document types are unsupported.'); });
  parser.on('opentag', tag => {
    const node = {
      name: tag.local,
      uri: tag.uri,
      attrs: Object.fromEntries(Object.values(tag.attributes).map(a => [a.name, a.value])),
      text: '',
      children: [],
    };
    stack.at(-1).children.push(node);
    stack.push(node);
  });
  parser.on('closetag', () => {
    const node = stack.pop();
    if (consumeRootChild && stack.length === 2) {
      const root = stack.at(-1);
      consumeRootChild(root, node);
      root.children.pop();
    }
  });
  parser.on('text', value => { stack.at(-1).text += value; });
  parser.on('cdata', value => { stack.at(-1).text += value; });
  parser.write(xml).close();
  return document.children[0];
}

const children = (node, name) => node?.children.filter(child => child.name === name && child.uri === node.uri) ?? [];
const child = (node, name) => children(node, name)[0];
const value = (node, name) => child(node, name)?.text.trim() ?? '';

function seconds(duration) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(duration);
  if (!match || !match.slice(1).some(Boolean)) return null;
  const time = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return Number.isFinite(time) ? time : null;
}

function decode(data, expected = channels) {
  if (!data?.text.trim()) throw new Error('Empty ChannelData.');
  const code = data.attrs.compressionCode ?? data.attrs.Compression ?? 'None';
  if (!['None', 'CountedZeroes'].includes(code)) throw new Error('Unsupported channel compression.');
  const tokens = data.text.trim().split(/\s+/);
  const counts = [];
  for (let i = 0; i < tokens.length; i++) {
    const count = Number(tokens[i]);
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid channel count.');
    if (code === 'CountedZeroes' && count === 0) {
      const length = Number(tokens[++i]);
      if (!Number.isInteger(length) || length < 1 || counts.length + length > channels) {
        throw new Error('Invalid CountedZeroes run.');
      }
      for (let j = 0; j < length; j++) counts.push(0);
    } else {
      counts.push(count);
    }
    if (counts.length > channels) throw new Error('Expected 1,024 channels.');
  }
  if (expected !== null && counts.length !== expected) throw new Error('Expected 1,024 channels.');
  return counts;
}

function energyGrid(text) {
  const coefficients = text.trim().split(/\s+/).map(Number);
  if (coefficients.length < 2 || coefficients.length > 3 || !coefficients.every(Number.isFinite)) return null;
  const [offset, gain, quadratic = 0] = coefficients;
  const energies = Array.from({ length: channels }, (_, i) => offset + i * (gain + i * quadratic));
  return energies.every((energy, i) => i === 0 || energy > energies[i - 1]) ? energies : null;
}

function bandRate(energies, counts, real) {
  return energies && real > 0 && energies[0] <= 620 && energies.at(-1) >= 705
    ? counts.reduce((sum, count, i) => sum + (energies[i] >= 620 && energies[i] <= 705 ? count : 0), 0) / real
    : null;
}

function quantile(values, fraction) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.floor((sorted.length - 1) * fraction)];
}

function quietLevel(rows, id) {
  // Use a sustained low segment. Some exports contain less than 10% quiet data.
  let lowest = Infinity;
  for (let i = 0; i <= rows.length - 7; i++) {
    const segment = rows.slice(i, i + 7);
    if (!segment.every((row, j) => j === 0 ||
        row.time - segment[j - 1].time === segment[j - 1].real * 1000)) continue;
    const rates = segment.map(row => row.spectra[id]?.rate);
    if (rates.every(Number.isFinite)) lowest = Math.min(lowest, quantile(rates, 0.5));
  }
  return Number.isFinite(lowest) ? lowest : null;
}

function estimateWindows(rows, target, detectorIds) {
  const limits = Object.fromEntries(detectorIds.map(id => {
    const baseline = quietLevel(rows, id);
    return [id, { baseline, quiet: Math.max(40, baseline * 2.5) }];
  }));
  const targetLimit = limits[target];
  const strongRate = quantile(rows.map(row => row.spectra[target]?.rate), 0.95);
  if (targetLimit.baseline === null || strongRate < Math.max(30, targetLimit.baseline * 4)) return [];
  const onThreshold = Math.max(60, targetLimit.baseline * 5, strongRate * 0.25);
  const groups = [];
  rows.forEach((row, i) => {
    const rate = row.spectra[target]?.rate;
    const otherRates = detectorIds.filter(id => id !== target).map(id => row.spectra[id]?.rate);
    const comparable = Number.isFinite(rate) && otherRates.every(Number.isFinite);
    let state = null;
    if (comparable && rate >= onThreshold && otherRates.every(other => rate >= 2 * other)) {
      state = 'on';
    } else if (comparable && detectorIds.every(id => limits[id].baseline !== null &&
        row.spectra[id].rate <= limits[id].quiet)) {
      state = 'off';
    }
    if (!state) return;
    const previous = groups.at(-1);
    const continuous = i > 0 && row.time - rows[i - 1].time === rows[i - 1].real * 1000;
    if (previous?.state === state && previous.end === i - 1 && continuous) {
      previous.end = i;
    } else {
      groups.push({ state, start: i, end: i });
    }
  });
  return groups.filter(group => group.end - group.start + 1 >= (group.state === 'on' ? 10 : 5));
}

function parsePsi(name, xml) {
  const root = readXml(xml);
  const info = child(root, 'RadInstrumentInformation');
  if (root?.uri !== namespace || root.name !== 'RadInstrumentData' ||
      !/^Physical Sciences Inc\.?$/i.test(value(info, 'RadInstrumentManufacturerName')) ||
      !/^PERM-Mobile$/i.test(value(info, 'RadInstrumentModelName'))) {
    throw new Error('Expected a PSI PERM-Mobile N42 export.');
  }
  const system = value(info, 'RadInstrumentIdentifier') || info.attrs.id;
  if (!system) throw new Error('Missing PSI instrument identifier.');
  const detectorIds = children(root, 'RadDetectorInformation')
    .filter(detector => value(detector, 'RadDetectorCategoryCode') === 'Gamma' &&
      value(detector, 'RadDetectorKindCode') === 'NaI')
    .map(detector => detector.attrs.id).filter(Boolean);
  const serial = /\bPERM[\s_-]*(?:M)?(\d+)\b/i.exec(name)?.[1];
  const targets = serial ? detectorIds.filter(id => id.endsWith(`-M${serial}`)) : [];
  if (targets.length !== 1) throw new Error('Filename must identify one declared PERM, for example PERM120.');
  const target = targets[0];
  const calibrations = new Map(children(root, 'EnergyCalibration').map(node =>
    [node.attrs.id, energyGrid(value(node, 'CoefficientValues'))]));
  const rows = children(root, 'RadMeasurement').map(measurement => {
    const stamp = value(measurement, 'StartDateTime');
    const time = Date.parse(stamp);
    if (!Number.isFinite(time) || !/(?:Z|[+-]\d\d:\d\d)$/.test(stamp)) {
      throw new Error('Measurement time must include a valid time zone.');
    }
    const real = seconds(value(measurement, 'RealTimeDuration'));
    const spectra = Object.create(null);
    for (const spectrum of children(measurement, 'Spectrum')) {
      const id = spectrum.attrs.radDetectorInformationReference;
      if (!detectorIds.includes(id)) continue;
      if (spectra[id]) throw new Error('Multiple spectra for the same PERM in one measurement.');
      const live = seconds(value(spectrum, 'LiveTimeDuration'));
      const cal = spectrum.attrs.energyCalibrationReference;
      const energies = calibrations.get(cal);
      const counts = decode(child(spectrum, 'ChannelData'));
      const rate = bandRate(energies, counts, real);
      spectra[id] = { live, cal, counts, rate };
    }
    return { time, real, label: value(measurement, 'MeasurementClassCode'), spectra };
  }).filter(row => Object.keys(row.spectra).length).sort((a, b) => a.time - b.time);
  if (!rows.some(row => row.spectra[target])) throw new Error('No spectra found for the target PERM.');
  if (rows.some((row, i) => i && row.time === rows[i - 1].time)) throw new Error('Duplicate measurement timestamp.');
  const windows = estimateWindows(rows, target, detectorIds);
  return { system, name, target, detectorIds, rows, windows, calibrations, vendor: 'PSI' };
}

function scoreWarnings(warnings) {
  return 100 / 2 ** new Set(warnings.map(warning => warning.code)).size;
}

function sumInterval(run, window) {
  const rows = run.rows.slice(window.start, window.end + 1);
  const spectra = rows.map(row => row.spectra[run.target]);
  const counts = Array(channels).fill(0);
  spectra.forEach(spectrum => spectrum.counts.forEach((count, i) => { counts[i] += count; }));
  const completeTiming = spectra.every((s, i) => s.live !== null && rows[i].real > 0 && s.live <= rows[i].real);
  const live = completeTiming ? spectra.reduce((sum, s) => sum + s.live, 0) : null;
  const energies = run.vendor === 'RSI'
    ? (spectra.every(s => s.energies === spectra[0].energies) ? spectra[0].energies : null)
    : (spectra.every(s => s.cal === spectra[0].cal) ? run.calibrations.get(spectra[0].cal) : null);
  return { counts, live, energies };
}

function rateSpectrum({ counts, live, energies }) {
  return energies && live > 0 ? energies.map((energy, i) => [energy, counts[i] / live]) : null;
}

function assessSourceOn(window, sum) {
  const { counts, live, energies } = sum;
  const deadTime = live === null ? null : 100 * (1 - live / window.seconds);
  const peak = estimatePeak(energies, counts);
  const warnings = [];
  if (deadTime > 50) warnings.push({ code: 'dead-time', message: 'Dead time exceeds 50%.' });
  if (peak !== null && Math.abs(peak - cesium) / cesium > 0.025) {
    warnings.push({ code: 'peak-position', message: 'Cs-137 peak position is outside ±2.5%.' });
  }
  return {
    deadTime, peak, warnings, score: scoreWarnings(warnings),
    spectrum: rateSpectrum(sum),
  };
}

function estimatePeak(energies, counts) {
  if (!energies) return null;
  const index = energies.reduce((best, e, i) => {
    if (e < 570 || e > 755 || i < 4 || i >= counts.length - 4) return best;
    const smooth = counts[i - 1] + counts[i] + counts[i + 1];
    return best === -1 || smooth > counts[best - 1] + counts[best] + counts[best + 1] ? i : best;
  }, -1);
  if (index === -1 || energies[index] < 580 || energies[index] > 745) return null;
  const region = energies.map((e, i) => ({ e, count: counts[i] })).filter(bin => Math.abs(bin.e - energies[index]) <= 35);
  if (region.length < 7) return null;
  const left = region[0].count;
  const right = region.at(-1).count;
  if (counts[index] < Math.max(20, 1.25 * Math.max(left, right))) return null;
  let weighted = 0;
  let net = 0;
  region.forEach((bin, i) => {
    const excess = Math.max(0, bin.count - (left + (right - left) * i / (region.length - 1)));
    weighted += bin.e * excess;
    net += excess;
  });
  return net > 0 ? weighted / net : null;
}

function reviewWindow(run, state, selection) {
  if (selection === null) return null;
  const range = Number.isInteger(selection) ? run.windows[selection] : selection;
  if (!['on', 'off'].includes(state) || !range || (Number.isInteger(selection) && range.state !== state)) {
    throw new Error(`Invalid source-${state} interval.`);
  }
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= run.rows.length) {
    throw new Error('Select an ordered start and end from the recorded frames.');
  }
  const rows = run.rows.slice(start, end + 1);
  if (rows.some((row, i) => !row.spectra[run.target] || !(row.real > 0) ||
      (i > 0 && !continuousFrames(run.vendor, rows[i - 1], row)))) {
    throw new Error('This interval contains missing frames or invalid acquisition times. Choose a continuous range.');
  }
  const window = {
    state, start, end, first: rows[0].time, last: rows.at(-1).time,
    seconds: rows.reduce((sum, row) => sum + row.real, 0),
  };
  const assessment = state === 'on' ? assessSourceOn(window, sumInterval(run, window)) : null;
  if (assessment && run.vendor === 'RSI') assessment.score = null;
  return { ...window, assessment };
}

function continuousFrames(vendor, previous, row) {
  if (vendor !== 'RSI') return row.time === previous.time + previous.real * 1000;
  // RadAssist timestamps can be rounded to whole seconds, independently of
  // each detector's subsecond acquisition duration.
  return row.recording === previous.recording && row.ordinal === previous.ordinal + 1 &&
    Math.abs(row.time - previous.time - previous.real * 1000) <= 1000;
}

function intervalsOverlap(on, off) {
  return Boolean(on && off && on.start <= off.end && off.start <= on.end);
}

function assessConfirmed(run, on, off) {
  if (on?.state !== 'on' || off?.state !== 'off' || intervalsOverlap(on, off)) {
    throw new Error('Confirm two separate source-on and source-off intervals.');
  }
  const onSum = sumInterval(run, on);
  const offSum = sumInterval(run, off);
  const result = assessSourceOn(on, onSum);
  const offRows = run.rows.slice(off.start, off.end + 1);
  const elevated = (run.vendor === 'RSI' ? [] : run.detectorIds).filter(id => {
    const baseline = quietLevel(run.rows, id);
    if (baseline === null) return false;
    const limit = Math.max(44, baseline * 2.5);
    return offRows.filter(row => row.spectra[id]?.rate > limit).length >= Math.max(3, Math.ceil(offRows.length * 0.1));
  });
  const contaminated = elevated.length > 0;
  const background = checkBackground(offSum, contaminated);
  const crystal = checkCrystal(onSum, offSum, result.peak, contaminated);
  const warnings = [...result.warnings, ...(crystal.warnings ?? [])];
  if (background.warning) warnings.push(background.warning);
  if (contaminated) warnings.push({
    code: 'background-contamination',
    message: `Elevated count rate near 662 keV during source-off on ${elevated.join(', ')}. Review the background selection.`,
  });
  return {
    ...result, warnings, score: crystal.status === 'evaluated' ? scoreWarnings(warnings) : null,
    background: background.lines, backgroundSpectrum: rateSpectrum(offSum), crystal,
  };
}

function review(run) {
  let plotTime = -Infinity;
  const timeline = run.rows.map(row => {
    plotTime = Math.max(row.time, plotTime + 1);
    return [plotTime, ...run.detectorIds.map(id => row.spectra[id]?.rate ?? null)];
  });
  const recording = run.recordings?.[0];
  const previewSpectrum = recording ? rateSpectrum(sumInterval(run, recording)) : null;
  return {
    name: run.name, system: run.system, vendor: run.vendor, target: run.target, detectorIds: run.detectorIds,
    timeline, recordings: run.recordings, frameTimes: run.vendor === 'RSI' ? run.rows.map(row => row.time) : null,
    previewSpectrum,
    windows: run.windows.map((window, i) => reviewWindow(run, window.state, i)),
  };
}

module.exports = {
  parsePsi, review, reviewWindow, intervalsOverlap, assessConfirmed, scoreWarnings,
  readXml, children, child, value, seconds, decode, energyGrid, bandRate, continuousFrames,
};
