'use strict';

const backgroundReferences = [
  { name: 'Bi-214', energy: 609.3, tolerance: 2.5 },
  { name: 'K-40', energy: 1460.8, tolerance: 2.5 },
  { name: 'Tl-208', energy: 2614.5, tolerance: 10 },
];

function bandSeparation(core, flank) {
  const scale = core.bins / flank.bins;
  const error = Math.sqrt(core.variance + scale ** 2 * flank.variance);
  return error > 0 ? (core.counts - scale * flank.counts) / error : 0;
}

// Estimate a peak above local sidebands, carrying counting variance through
// background subtraction. The reported SNR is a screening statistic.
function strongestPeak(spectrum, low, high, criteria) {
  const { energies, counts, variance } = spectrum;
  const candidates = [];
  for (const [i, energy] of energies.entries()) {
    if (energy < low || energy > high || criteria.exclude?.(energy)) continue;
    const halfWidth = Math.max(12, 0.9 * Math.sqrt(energy));
    const available = Math.min(energy - energies[0], energies.at(-1) - energy);
    const outer = criteria.nearUpperLimit ? Math.min(3 * halfWidth, available) : 3 * halfWidth;
    // Tl-208 can fall near the upper calibration limit. For that line, use
    // both closer flanks when there is insufficient range for both full ones.
    if (outer > available || outer < 1.9 * halfWidth) continue;
    const flankStart = Math.min(2 * halfWidth, 0.72 * outer);
    const bands = Array.from({ length: 5 }, () => ({ bins: 0, counts: 0, variance: 0 }));
    let strongestBin = i;
    // Keep the center bin separate from the half-peak shape tests. A single
    // spike or the shoulder of a falling continuum cannot establish a peak.
    for (let j = i; j >= 0 && energies[j] >= energy - outer; j--) {
      const distance = energy - energies[j];
      if (distance <= halfWidth) {
        addBin(j, 1);
        if (j < i) addBin(j, 3);
      } else if (distance >= flankStart) addBin(j, 0);
    }
    for (let j = i + 1; j < energies.length && energies[j] <= energy + outer; j++) {
      const distance = energies[j] - energy;
      if (distance <= halfWidth) {
        addBin(j, 1);
        addBin(j, 4);
      } else if (distance >= flankStart) addBin(j, 2);
    }
    const [left, core, right, leftCore, rightCore] = bands;
    if (left.bins < 3 || core.bins < 3 || right.bins < 3) continue;
    const leftWeight = core.bins / (2 * left.bins);
    const rightWeight = core.bins / (2 * right.bins);
    const baseline = leftWeight * left.counts + rightWeight * right.counts;
    const area = core.counts - baseline;
    const error = Math.sqrt(core.variance + leftWeight ** 2 * left.variance + rightWeight ** 2 * right.variance);
    const snr = error > 0 ? area / error : 0;
    const average = core.counts / core.bins;
    const higherSide = Math.max(left.counts / left.bins, right.counts / right.bins);
    const shape = criteria.shape;
    // Recheck the shape without its strongest bin so a channel spike cannot
    // supply the evidence on a continuum shoulder.
    const broadCore = omitStrongest(core);
    const broadLeft = strongestBin < i ? omitStrongest(leftCore) : leftCore;
    const broadRight = strongestBin > i ? omitStrongest(rightCore) : rightCore;
    const resolvedShape = !shape || (broadLeft.bins >= 3 && broadRight.bins >= 3 &&
      Math.min(bandSeparation(broadCore, left), bandSeparation(broadCore, right)) >= shape.flankSNR &&
      bandSeparation(broadLeft, left) >= shape.halfSNR && bandSeparation(broadRight, right) >= shape.halfSNR);
    if (resolvedShape && area >= criteria.minArea && snr >= criteria.snr &&
        average > higherSide + (criteria.sideProminence ?? 0) * Math.max(0, higherSide) &&
        area >= criteria.prominence * Math.max(0, baseline)) {
      candidates.push({ energy, snr, area });
    }

    function addBin(j, band) {
      bands[band].bins++;
      bands[band].counts += counts[j];
      bands[band].variance += variance[j];
      if (band === 1 && counts[j] > counts[strongestBin]) strongestBin = j;
    }

    function omitStrongest(band) {
      return {
        bins: band.bins - 1, counts: band.counts - counts[strongestBin],
        variance: Math.max(0, band.variance - variance[strongestBin]),
      };
    }
  }
  if (!criteria.rank) return candidates.reduce((best, peak) => !best || peak.snr > best.snr ? peak : best, null);
  // Rank separate peaks without pulling the measured center of an individual
  // peak toward the expected energy.
  const peaks = candidates.filter(peak => !candidates.some(candidate =>
    candidate.snr > peak.snr && Math.abs(candidate.energy - peak.energy) <= 20));
  const rank = peak => criteria.rank(peak.energy, peak.snr);
  return peaks.reduce((best, peak) => !best || rank(peak) > rank(best) ? peak : best, null);
}

function checkBackground(off, contaminated) {
  const lines = backgroundReferences.map(reference => {
    if (contaminated || !off.energies) return { ...reference, status: 'unavailable' };
    const { energy, tolerance } = reference;
    const wide = reference.name === 'Tl-208';
    const search = energy * (wide ? 0.13 : 0.075);
    const outer = (wide ? 1.9 : 3) * Math.max(12, 0.9 * Math.sqrt(energy));
    if (energy - outer < off.energies[0] || energy + outer > off.energies.at(-1)) {
      return { ...reference, status: 'out-of-range' };
    }
    const criteria = { minArea: 24, snr: 4, prominence: 0.08 };
    if (wide) {
      criteria.nearUpperLimit = true;
      criteria.shape = { flankSNR: 2, halfSNR: 1 };
      // Prefer the best-supported near-nominal line when the wider Tl window
      // contains more than one candidate.
      criteria.rank = (position, snr) => snr * Math.exp(-0.5 * ((position - energy) / (0.085 * energy)) ** 2);
    }
    const peak = strongestPeak({ ...off, variance: off.counts }, energy - search, energy + search, criteria);
    if (!peak) return { ...reference, status: 'unresolved' };
    const deviation = 100 * (peak.energy - energy) / energy;
    return { ...reference, measured: peak.energy, deviation, status: Math.abs(deviation) > tolerance ? 'shifted' : 'in-range' };
  });
  const shifted = lines.filter(line => line.status === 'shifted');
  return {
    lines,
    warning: shifted.length ? {
      code: 'background-position',
      message: `Background peak${shifted.length === 1 ? '' : 's'} outside tolerance (${shifted.map(line => `${line.name} ±${line.tolerance}%`).join(', ')}). Review the background energy calibration.`,
    } : null,
  };
}

function checkCrystal(on, off, peak, contaminated) {
  if (contaminated) return { status: 'unavailable', reason: 'The selected background contains elevated counts near the Cs-137 peak.' };
  if (!(on.live > 0 && off.live > 0) || !on.energies || !off.energies ||
      !on.energies.every((energy, i) => energy === off.energies[i])) {
    return { status: 'unavailable', reason: 'Comparable calibrations and valid live times are required for background subtraction.' };
  }
  if (peak === null || on.energies[0] > 200 || on.energies.at(-1) < 2 * peak + 170) {
    return { status: 'unavailable', reason: 'The Cs-137 peak or the required energy range could not be evaluated.' };
  }
  const scale = on.live / off.live;
  const net = {
    energies: on.energies,
    counts: on.counts.map((count, i) => count - scale * off.counts[i]),
    variance: on.counts.map((count, i) => count + scale ** 2 * off.counts[i]),
  };
  const spectrum = net.energies.map((energy, i) => [energy, net.counts[i] / on.live]);
  // The broad Compton continuum does not count as a separate peak. Keep the
  // lower-energy search clear of the backscatter feature and the Compton edge.
  const primary = strongestPeak(net, peak - 12, peak + 12, { minArea: 200, snr: 8, prominence: 0.12 });
  if (!primary) return {
    status: 'unavailable',
    reason: 'The source-on interval has insufficient resolved Cs-137 signal after background subtraction.',
    spectrum,
  };
  const criteria = { minArea: 50, snr: 6, prominence: 0.2, shape: { flankSNR: 3, halfSNR: 2 } };
  const low = strongestPeak(net, 270, Math.min(420, 0.72 * peak - 67), {
    ...criteria, prominence: 0.25, sideProminence: 0.12,
  });
  const sumCenter = 2 * peak;
  const sumPeak = strongestPeak(net, sumCenter - 65, sumCenter + 65, criteria);
  const high = strongestPeak(net, Math.max(755, peak + 95), on.energies.at(-1), {
    ...criteria, exclude: energy => Math.abs(energy - sumCenter) < 125,
  });
  const warnings = [];
  if (low || high) {
    const features = [low, high].filter(Boolean);
    warnings.push({
      code: 'possible-crystal-damage',
      message: `Unexpected spectral feature${features.length > 1 ? 's' : ''} near ${features.map(item => `${Math.round(item.energy)} keV`).join(' and ')}. Review for possible crystal damage.`,
    });
  }
  if (sumPeak) warnings.push({
    code: 'sum-peak',
    message: `Spectral feature near ${Math.round(sumPeak.energy)} keV is close to twice the Cs-137 energy. Pulse pileup is a possible cause.`,
  });
  return { status: 'evaluated', warnings, features: { low, high, sumPeak }, spectrum };
}

module.exports = { checkBackground, checkCrystal };
