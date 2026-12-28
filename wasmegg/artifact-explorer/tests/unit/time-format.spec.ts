// `formatDuration` (`lib/time.ts`). The first block repeats the cases of `lib/time.spec.ts`, which `lib`'s own jest
// setup does not run. The last block checks the default spelling against an independent copy of it, because the rest of
// the monorepo calls `formatDuration` without `units`.

import { describe, expect, it } from 'vitest';
import { formatDuration } from 'lib';

describe('formatDuration', () => {
  it('spells XdXhXm by default, trimmed or not', () => {
    expect(formatDuration(90_061)).toBe('1d1h1m');
    expect(formatDuration(90_061, true)).toBe('1d1h1m');
    expect(formatDuration(86_400, true)).toBe('1d');
    expect(formatDuration(30)).toBe('0d0h0m');
    expect(formatDuration(30, true)).toBe('0m');
  });

  it('caps at the largest unit asked for instead of rolling up', () => {
    expect(formatDuration(172_800, true, { max: 'h' })).toBe('48h');
    expect(formatDuration(138_240, true, { max: 'h' })).toBe('38h24m');
    expect(formatDuration(400 * 86_400, true, { max: 'd' })).toBe('400d');
  });

  it('goes down to seconds when asked, and leaves them out when there are none', () => {
    expect(formatDuration(172_782, true, { max: 'h', min: 's' })).toBe('47h59m42s');
    expect(formatDuration(138_240, true, { max: 'h', min: 's' })).toBe('38h24m');
    expect(formatDuration(90, true, { min: 's' })).toBe('1m30s');
    expect(formatDuration(30, true, { min: 's' })).toBe('30s');
  });

  it('writes zero in the finest unit allowed', () => {
    expect(formatDuration(0, true, { min: 's' })).toBe('0s');
    expect(formatDuration(0, true)).toBe('0m');
  });

  it('keeps `Forever` and `>100yr` whatever units it is given, and years without any', () => {
    expect(formatDuration(Infinity, true, { max: 'h' })).toBe('Forever');
    expect(formatDuration(4_000_000_000, true, { max: 'h' })).toBe('>100yr');
    expect(formatDuration(31_536_000 + 90_061, true)).toBe('1y1d');
  });

  it('drops hours past a year only when the year itself is spelled out', () => {
    expect(formatDuration(2 * 31_536_000 + 3_600, true, { max: 'h' })).toBe('17521h');
    expect(formatDuration(2 * 31_536_000 + 3_600, true, { max: 'd' })).toBe('730d1h');
  });
});

// The default spelling, which never shows seconds.
function referenceSpelling(seconds: number, trim = false): string {
  if (seconds < 0) {
    return '-' + referenceSpelling(-seconds);
  }
  if (seconds < 60) {
    return trim ? '0m' : '0d0h0m';
  }
  if (!isFinite(seconds)) {
    return 'Forever';
  }
  if (seconds > 3_153_600_000) {
    return '>100yr';
  }
  const yy = Math.floor(seconds / 31_536_000);
  seconds -= yy * 31536000;
  const dd = Math.floor(seconds / 86400);
  seconds -= dd * 86400;
  const hh = Math.floor(seconds / 3600);
  seconds -= hh * 3600;
  const mm = Math.floor(seconds / 60);
  let s = '';
  if (yy > 0) {
    s += `${yy}y`;
  }
  if (!trim || dd > 0) {
    s += `${dd}d`;
  }
  if (!trim || yy < 1) {
    if (!trim || hh > 0) {
      s += `${hh}h`;
    }
    if (!trim || mm > 0) {
      s += `${mm}m`;
    }
  }
  return s;
}

describe('formatDuration default spelling', () => {
  it('matches the reference copy at every size, sign and trim setting', () => {
    const small = [0, 0.5, 1, 59, 59.999, 60, 61, 90.5, 3599, 3600, 3661, 86_399, 86_400, 90_061, 172_782];
    const large = [31_535_999, 31_536_000, 31_536_000 + 90_061, 2 * 31_536_000 + 3_600, 3_153_600_000];
    const samples = [...small, ...large, 3_153_600_001, Infinity, NaN];
    // And a spread across the whole range, with fractional seconds.
    for (let x = 0.37; x < 4e9; x = x * 1.37 + 11) samples.push(x);
    for (const s of [...samples, ...samples.map(v => -v)]) {
      for (const trim of [false, true])
        expect(formatDuration(s, trim), `${s} trim=${trim}`).toBe(referenceSpelling(s, trim));
    }
  });
});
