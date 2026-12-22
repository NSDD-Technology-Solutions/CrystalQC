'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { n42Vendor, parseRsi, mergeRsi } = require('../rsi');
const { review, reviewWindow, assessConfirmed } = require('../psi');

const sample = path.join(__dirname, '..', 'Example RSI spectra', 'RSI_Survey_20220401_210611.n42');

test('RadAssist survey imports four virtual detectors and leaves all scans unclassified', { skip: !fs.existsSync(sample) && 'Local RSI fixture is not present' }, () => {
  const xml = fs.readFileSync(sample, 'utf8');
  assert.equal(n42Vendor(xml), 'RSI');
  const runs = parseRsi(path.basename(sample), xml);
  assert.deepEqual(runs.map(run => run.target), ['VD1', 'VD2', 'VD3', 'VD4']);
  for (const run of runs) {
    const data = review(run);
    assert.equal(run.system, 'RSI RS-705 6045');
    assert.equal(data.timeline.length, 3613);
    assert.equal(data.recordings.length, 1);
    assert.equal(data.previewSpectrum.length, 1024);
    assert.equal(run.rows[0].spectra[run.target].counts.length, 1024);
    assert.equal(run.rows[0].label, 'Item');
    assert.deepEqual(data.windows, []);
    assert.ok(data.timeline.every((row, i) => i === 0 || row[0] > data.timeline[i - 1][0]));
    const on = reviewWindow(run, 'on', { start: 60, end: 180 });
    const off = reviewWindow(run, 'off', { start: 200, end: 320 });
    assert.equal(assessConfirmed(run, on, off).score, null);
  }
});

function checkoutXml(stamp, type, foreground, { instrument = 6045, live = 119 } = {}) {
  const peak = (e, center, width, height) => height * Math.exp(-0.5 * ((e - center) / width) ** 2);
  const counts = Array.from({ length: 1024 }, (_, i) => {
    const e = i * 3;
    return Math.round((live / 119) * (42 + peak(e, 609.3, 19, 215) + peak(e, 1460.8, 33, 135) + peak(e, 2614.5, 42, 105)
      + (foreground ? peak(e, 662, 20, 2100) + 235 / (1 + Math.exp((e - 477) / 10)) : 0)));
  });
  return `<N42InstrumentData xmlns="http://physics.nist.gov/Divisions/Div846/Gp4/ANSIN4242/2005/ANSIN4242">
    <Measurement><InstrumentInformation><Manufacturer>Radiation Solutions Inc.</Manufacturer>
      <InstrumentModel>RS-705</InstrumentModel><InstrumentID>${instrument}</InstrumentID></InstrumentInformation>
      <DetectorData><StartTime>${stamp}</StartTime>
        <DetectorMeasurement Detector="VD1" DetectorType="Gamma"><SpectrumMeasurement>
          <Spectrum CalibrationIDs="CmpEnCal"><ChannelData Compression="CountedZeroes">0 256</ChannelData></Spectrum>
          <Spectrum CalibrationIDs="LinEnCal"><RealTime>PT120S</RealTime><LiveTime>PT${live}S</LiveTime>
            <SourceType>${type}</SourceType><ChannelData>${counts.join(' ')}</ChannelData>
          </Spectrum>
        </SpectrumMeasurement></DetectorMeasurement>
      </DetectorData>
    </Measurement>
    <Calibration Type="Energy" EnergyUnits="keV" ID="LinEnCal">
      <Equation Model="Polynomial"><Coefficients>0 3</Coefficients></Equation>
    </Calibration>
  </N42InstrumentData>`;
}

test('separate RadAssist scans merge by instrument and detector and use shared quality checks', () => {
  const [background] = parseRsi('off.n42', checkoutXml('2022-04-01T19:00:00Z', 'Background', false));
  const [foreground] = parseRsi('on.n42', checkoutXml('2022-04-01T19:02:30Z', 'Foreground', true, { live: 59 }));
  const run = mergeRsi(foreground, background);
  const data = review(run);
  assert.deepEqual(data.windows.map(window => window.state), ['off','on']);
  assert.equal(data.recordings.length, 2);
  const result = assessConfirmed(run, data.windows[1], data.windows[0]);
  assert.ok(Math.abs(result.peak - 662) < 4);
  assert.ok(result.deadTime > 50);
  assert.equal(result.crystal.status, 'evaluated');
  assert.ok(result.background.every(line => line.status === 'in-range'));
  assert.deepEqual(result.warnings.map(warning => warning.code), ['dead-time']);
  assert.equal(result.score, 50);
  const [other] = parseRsi('other.n42', checkoutXml('2022-04-01T19:02:30Z', 'Item', true, { instrument: 6046 }));
  assert.throws(() => mergeRsi(run, other), /match the instrument/);
});

test('generic Item scans can be manually designated and Calibration scans remain unassigned', () => {
  const [background] = parseRsi('off.n42', checkoutXml('2022-04-01T19:00:00Z', 'Item', false));
  const [foreground] = parseRsi('on.n42', checkoutXml('2022-04-01T19:02:30Z', 'Item', true));
  const [calibration] = parseRsi('reference.n42', checkoutXml('2022-04-01T19:05:00Z', 'Calibration', true));
  const run = mergeRsi(mergeRsi(foreground, background), calibration);
  const data = review(run);
  assert.equal(data.recordings.length, 3);
  assert.deepEqual(data.windows, []);
  const on = reviewWindow(run, 'on', data.recordings[1]);
  const off = reviewWindow(run, 'off', data.recordings[0]);
  assert.equal(assessConfirmed(run, on, off).score, 100);
  assert.throws(() => reviewWindow(run, 'off', { start: 0, end: 1 }), /continuous range/);
});
