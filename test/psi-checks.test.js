'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkBackground, checkCrystal } = require('../psi-checks');
const { scoreWarnings } = require('../psi');

const energies = Array.from({ length: 1024 }, (_, i) => i * 3);
const gaussian = (e, center, width, height) => height * Math.exp(-0.5 * ((e - center) / width) ** 2);

function offSpectrum(potassium = 1460.8, thallium = 2614.5) {
  return {
    energies, live: 100,
    counts: energies.map(e => Math.round(45 + gaussian(e, 609.3, 19, 230)
      + gaussian(e, potassium, 33, 130) + gaussian(e, thallium, 42, 100))),
  };
}

function onSpectrum(off, extras = []) {
  return {
    energies, live: 200,
    counts: energies.map((e, i) => Math.round(2 * off.counts[i] + gaussian(e, 662, 20, 2200)
      + gaussian(e, 190, 17, 210) + 260 / (1 + Math.exp((e - 477) / 10))
      + extras.reduce((sum, [center, width, height]) => sum + gaussian(e, center, width, height), 0))),
  };
}

test('background reports in-range and displaced peaks and leaves unresolved lines unscored', () => {
  const normal = checkBackground(offSpectrum(), false);
  assert.ok(normal.lines.every(line => line.status === 'in-range'));
  assert.equal(normal.warning, null);
  const shifted = checkBackground(offSpectrum(1525), false);
  assert.equal(shifted.lines.find(line => line.name === 'K-40').status, 'shifted');
  assert.equal(shifted.warning.code, 'background-position');
  const empty = checkBackground({ energies, counts: energies.map(() => 1) }, false);
  assert.ok(empty.lines.every(line => line.status === 'unresolved'));
  assert.equal(empty.warning, null);
});

test('Tl-208 uses a ±10% tolerance on both sides of 2614.5 keV', () => {
  for (const [energy, expected] of [[2370, 'in-range'], [2855, 'in-range'], [2315, 'shifted'], [2905, 'shifted']]) {
    const check = checkBackground(offSpectrum(1460.8, energy), false);
    const thallium = check.lines.find(line => line.name === 'Tl-208');
    assert.equal(thallium.tolerance, 10);
    assert.equal(thallium.status, expected);
    assert.equal(Boolean(check.warning), expected === 'shifted');
    if (check.warning) assert.match(check.warning.message, /Tl-208 ±10%/);
  }
});

test('live-time subtraction preserves a normal Cs-137 spectrum without scoring its Compton features', () => {
  const off = offSpectrum();
  const on = onSpectrum(off);
  const highBin = 990;
  on.counts[highBin] -= 10;
  const result = checkCrystal(on, off, 662, false);
  assert.equal(result.status, 'evaluated');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.spectrum[highBin], [energies[highBin], -10 / on.live]);
  const sourcePeakIndex = Math.round(662 / 3);
  assert.deepEqual(result.spectrum[sourcePeakIndex], [
    energies[sourcePeakIndex], on.counts[sourcePeakIndex] / on.live - off.counts[sourcePeakIndex] / off.live,
  ]);
});

test('extra low and high peaks yield one damage warning and a sum feature yields a separate warning', () => {
  const off = offSpectrum(1525);
  const on = onSpectrum(off, [[350, 15, 400], [1000, 28, 400], [1324, 32, 400]]);
  const result = checkCrystal(on, off, 662, false);
  assert.equal(result.status, 'evaluated');
  assert.ok(result.features.low && result.features.high && result.features.sumPeak);
  assert.deepEqual(result.warnings.map(warning => warning.code), ['possible-crystal-damage', 'sum-peak']);
  assert.equal(scoreWarnings(result.warnings), 25);
  assert.equal(scoreWarnings([...result.warnings, checkBackground(off, false).warning]), 12.5);
});

test('sum peak alone does not also generate a possible crystal-damage warning', () => {
  const off = offSpectrum();
  const result = checkCrystal(onSpectrum(off, [[1324, 32, 400]]), off, 662, false);
  assert.deepEqual(result.warnings.map(warning => warning.code), ['sum-peak']);
});

test('a continuum shoulder and a single-bin spike do not pass as a sum peak', () => {
  const off = offSpectrum();
  const on = onSpectrum(off);
  on.counts = on.counts.map((count, i) => {
    const e = energies[i];
    const shoulder = e > 1180 && e < 1520 ? 150 / (1 + Math.exp((e - 1370) / 10)) : 0;
    return Math.round(count + shoulder + (e === 1323 ? 1800 : 0));
  });
  assert.equal(checkCrystal(on, off, 662, false).features.sumPeak, null);
});

test('unusable live time or energy calibration prevents background subtraction', () => {
  const off = offSpectrum();
  const on = onSpectrum(off);
  assert.equal(checkCrystal(on, { ...off, live: null }, 662, false).status, 'unavailable');
  assert.equal(checkCrystal(on, { ...off, energies: energies.map(e => e + 1) }, 662, false).status, 'unavailable');
});
