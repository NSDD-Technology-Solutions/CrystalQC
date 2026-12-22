'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parsePsi, review, reviewWindow, intervalsOverlap, assessConfirmed, scoreWarnings } = require('../psi');

const folder = path.join(__dirname, '..', 'Example PSI spectra');
const expected = {
  120: { system: '226-D021', on: ['07:46:33', '07:54:24'], off: ['07:42:28', '07:46:28'], frames: 836 },
  121: { system: '226-D021', on: ['07:35:05', '07:42:26'], off: ['07:34:24', '07:35:02'], frames: 484 },
  122: { system: '226-D022', on: ['07:02:05', '07:04:30'], off: ['07:04:42', '07:08:04'], frames: 849 },
  123: { system: '226-D022', on: ['07:23:12', '07:29:58'], off: ['07:17:13', '07:23:10'], frames: 767 },
};
const stamp = time => new Date(time).toISOString().slice(11, 19);
const names = fs.existsSync(folder) ? fs.readdirSync(folder).filter(name => /\.xml$/i.test(name)) : [];
const sampleFor = serial => names.find(file => new RegExp(`PERM\\s*${serial}\\b`).test(file));
const missingSample = 'Local PSI fixture is not present';

for (const [serial, scenario] of Object.entries(expected)) {
  const name = sampleFor(serial);
  test(`PERM ${serial}: recover source-on and clean source-off intervals`, { skip: !name && missingSample }, () => {
    const run = parsePsi(name, fs.readFileSync(path.join(folder, name), 'utf8'));
    const result = review(run);
    assert.equal(result.system, scenario.system);
    assert.equal(result.target, `PERM-226-M${serial}`);
    assert.equal(result.timeline.length, scenario.frames);
    for (const state of ['on', 'off']) {
      const match = result.windows.filter(window => window.state === state).sort((a, b) => b.seconds - a.seconds)[0];
      assert.deepEqual([stamp(match.first), stamp(match.last)], scenario[state]);
    }
    const index = run.windows.findIndex(window => window.state === 'on');
    const on = run.windows[index];
    const completed = reviewWindow(run, 'on', index).assessment;
    assert.equal(completed.deadTime, 0);
    assert.equal(completed.spectrum.length, 1024);
    assert.ok(completed.peak >= 625 && completed.peak <= 690);
    if (serial === '122') {
      assert.equal(on.start, 0);
      assert.equal(completed.score, 50);
      assert.equal(completed.warnings[0].code, 'peak-position');
    }
    // Simulate measured high dead time in an otherwise identical acquisition.
    for (const row of run.rows.slice(on.start, on.end + 1)) row.spectra[run.target].live = 0.5;
    assert.equal(reviewWindow(run, 'on', index).assessment.warnings.some(warning => warning.code === 'dead-time'), false);
    for (const row of run.rows.slice(on.start, on.end + 1)) row.spectra[run.target].live = 0.49;
    const highDeadTime = reviewWindow(run, 'on', index).assessment;
    assert.ok(highDeadTime.warnings.some(warning => warning.code === 'dead-time'));
    if (serial === '122') assert.equal(highDeadTime.score, 25);
  });
}

test('scores halve for each distinct warning', () => {
  assert.equal(scoreWarnings([]), 100);
  assert.equal(scoreWarnings([{ code: 'peak' }]), 50);
  assert.equal(scoreWarnings([{ code: 'peak' }, { code: 'timing' }, { code: 'peak' }]), 25);
});

const sample120 = sampleFor(120);
test('manual intervals can use recorded frames outside the suggestions', { skip: !sample120 && missingSample }, () => {
  const run = parsePsi(sample120, fs.readFileSync(path.join(folder, sample120), 'utf8'));
  const manual = reviewWindow(run, 'on', { start: 370, end: 415 });
  assert.equal(manual.seconds, 46);
  assert.equal(manual.assessment.deadTime, 0);
  assert.equal(manual.assessment.spectrum.length, 1024);
  const off = reviewWindow(run, 'off', { start: 125, end: 145 });
  assert.equal(intervalsOverlap(manual, off), false);
  assert.equal(intervalsOverlap(manual, reviewWindow(run, 'off', { start: 395, end: 417 })), true);
  assert.throws(() => reviewWindow(run, 'off', { start: 5, end: 4 }), /ordered start and end/);
  run.rows[130].spectra = {};
  assert.throws(() => reviewWindow(run, 'off', { start: 125, end: 145 }), /missing frames/);
});

test('PSI confirmation uses the chosen background and detects companion exposure', { skip: !sample120 && missingSample }, () => {
  const run = parsePsi(sample120, fs.readFileSync(path.join(folder, sample120), 'utf8'));
  const result = review(run);
  const on = result.windows.find(window => window.state === 'on');
  const off = result.windows.find(window => window.state === 'off');
  const clean = assessConfirmed(run, on, off);
  assert.ok(clean.background.some(line => line.name === 'K-40' && line.status === 'in-range'));
  assert.equal(clean.crystal.status, 'evaluated');
  assert.equal(clean.score, scoreWarnings(clean.warnings));
  const exposed = reviewWindow(run, 'off', { start: 5, end: 100 });
  const resultWithExposure = assessConfirmed(run, on, exposed);
  assert.ok(resultWithExposure.warnings.some(warning =>
    warning.code === 'background-contamination' && warning.message.includes('M121')));
  assert.equal(resultWithExposure.score, null);
  assert.equal(resultWithExposure.crystal.status, 'unavailable');
  assert.ok(resultWithExposure.background.every(line => line.status === 'unavailable'));
  assert.throws(() => assessConfirmed(run, on, { ...on, state: 'off' }), /separate/);
});

const comparisonSamples = [122, 123].map(sampleFor);
test('reviewed PERM 122 and 123 ranges produce no sum-peak or Tl-208 offset warning', { skip: !comparisonSamples.every(Boolean) && missingSample }, () => {
  for (const name of comparisonSamples) {
    const run = parsePsi(name, fs.readFileSync(path.join(folder, name), 'utf8'));
    const { windows } = review(run);
    const longest = state => windows.filter(window => window.state === state).sort((a, b) => b.seconds - a.seconds)[0];
    const result = assessConfirmed(run, longest('on'), longest('off'));
    assert.equal(result.crystal.status, 'evaluated');
    assert.equal(result.crystal.features.sumPeak, null, name);
    assert.equal(result.background.find(line => line.name === 'Tl-208').status, 'in-range', name);
    assert.ok(!result.warnings.some(warning => ['sum-peak', 'background-position'].includes(warning.code)), name);
  }
});

test('unrelated XML and XML document types are rejected', () => {
  assert.throws(() => parsePsi('PERM120.xml', '<unrelated/>'), /Expected a PSI/);
  assert.throws(() => parsePsi('PERM120.xml', '<!DOCTYPE x><x/>'), /document types/);
});
