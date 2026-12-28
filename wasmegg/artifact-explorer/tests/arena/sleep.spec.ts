// The arena's sleep model: which variants a launch splits into, and what a slot holds.

import { describe, expect, it } from 'vitest';
import { DAY_SECONDS, sleepCapacity, sleepVariants, startVariants, wakeOffsetOf } from './sleep';

const H = 3600;

interface Opt {
  id: string;
  actualTime: number;
  rawTime: number;
  nights?: number;
}

const opt = (hours: number, rawHours = hours): Opt => ({ id: 'x', actualTime: hours * H, rawTime: rawHours * H });

// Each variant as [waking hours, nights], rounded to a thousandth of an hour.
const shape = (variants: readonly Opt[]) =>
  variants.map(v => [Math.round((v.actualTime / H) * 1000) / 1000, v.nights ?? 0]);

describe('sleepVariants', () => {
  it('is the identity with no sleep: same array, no `nights` field', () => {
    const menu = [opt(0.33), opt(19.2), opt(38.4)];
    expect(sleepVariants(menu, 0)).toBe(menu);
    expect(menu.every(o => !('nights' in o))).toBe(true);
  });

  it('splits real missions on a day of 16 waking hours', () => {
    const S = 8 * H;
    // Chicken One, Short: in the day, or launched at bedtime.
    expect(shape(sleepVariants([opt(0.33)], S))).toEqual([
      [0.33, 0],
      [0, 1],
    ]);
    // Henerprise, Short.
    expect(shape(sleepVariants([opt(9.6)], S))).toEqual([
      [9.6, 0],
      [1.6, 1],
    ]);
    // Henerprise, Standard: too long for one waking window.
    expect(shape(sleepVariants([opt(19.2)], S))).toEqual([[11.2, 1]]);
    // Atreggies Henliner, Standard.
    expect(shape(sleepVariants([opt(28.8)], S))).toEqual([
      [20.8, 1],
      [16, 2],
    ]);
    // Henerprise, Extended.
    expect(shape(sleepVariants([opt(38.4)], S))).toEqual([
      [30.4, 1],
      [22.4, 2],
    ]);
  });

  it('splits by the launch period, not the flight time, when the period is longer', () => {
    // Low effort: a 0.5h flight with a 24h launch period costs what a 24h ship does.
    const floored = sleepVariants([opt(24, 0.5)], 8 * H);
    expect(shape(floored)).toEqual(shape(sleepVariants([opt(24)], 8 * H)));
    expect(shape(floored)).toEqual([
      [16, 1],
      [16, 2],
    ]);
    expect(floored.every(v => v.rawTime === 0.5 * H)).toBe(true);
  });

  it('rejects a sleep window of a whole day or more', () => {
    expect(() => sleepVariants([opt(1)], DAY_SECONDS)).toThrow();
    expect(() => sleepVariants([opt(1)], -1)).toThrow();
  });

  it('gives each overnight variant its own id and keeps the daytime one', () => {
    const v = sleepVariants([opt(9.6)], 8 * H);
    expect(v.map(o => o.id)).toEqual(['x', 'x~night1']);
  });

  it('follows the formula at every flight time and sleep length', () => {
    // A flight over m nights spans the m-1 waking windows between them, and at least d - m*S waking seconds. A daytime
    // variant fits in one waking window.
    for (const sleepHours of [4, 6, 8, 10, 12]) {
      const S = sleepHours * H;
      const W = DAY_SECONDS - S;
      for (let d = 0; d <= 4 * DAY_SECONDS; d += 1234.5) {
        const variants = sleepVariants<Opt>([{ id: 'x', actualTime: d, rawTime: d }], S);
        expect(variants.length).toBeGreaterThan(0);
        for (const v of variants) {
          const m = v.nights ?? 0;
          if (m === 0) {
            expect(d).toBeLessThanOrEqual(W);
            expect(v.actualTime).toBe(d);
            continue;
          }
          expect(v.actualTime).toBe(Math.max(d - m * S, (m - 1) * W));
          // The flight times that can span m nights.
          expect(d).toBeGreaterThanOrEqual((m - 1) * DAY_SECONDS);
          expect(d).toBeLessThanOrEqual(m * DAY_SECONDS + W);
        }
      }
    }
  });
});

describe('sleepCapacity', () => {
  it('counts whole nights and the waking time around them', () => {
    const S = 8 * H;
    expect(sleepCapacity(3 * DAY_SECONDS, S)).toEqual({ wakingSecondsPerSlot: 3 * 16 * H, nightsPerSlot: 3 });
    // A trailing partial day contributes at most one waking window, and its partial night nothing.
    expect(sleepCapacity(3 * DAY_SECONDS + 10 * H, S)).toEqual({
      wakingSecondsPerSlot: 3 * 16 * H + 10 * H,
      nightsPerSlot: 3,
    });
    expect(sleepCapacity(3 * DAY_SECONDS + 20 * H, S)).toEqual({
      wakingSecondsPerSlot: 4 * 16 * H,
      nightsPerSlot: 3,
    });
    // Under a day: no night at all.
    expect(sleepCapacity(5 * H, S)).toEqual({ wakingSecondsPerSlot: 5 * H, nightsPerSlot: 0 });
  });
});

describe('a wake offset', () => {
  const S = 8 * H;
  it('counts what is left of the first day, and nights at the usual hours', () => {
    // Four hours awake, three days: 12 + 16 + 16 waking hours, then the 4 of the fourth morning.
    expect(sleepCapacity(3 * DAY_SECONDS, S, 4 * H)).toEqual({ wakingSecondsPerSlot: 48 * H, nightsPerSlot: 3 });
    // At bedtime: the first night at once, then three whole waking windows.
    expect(sleepCapacity(3 * DAY_SECONDS, S, 16 * H)).toEqual({ wakingSecondsPerSlot: 48 * H, nightsPerSlot: 3 });
    // Twelve hours awake, two and a half days: 4 + 16 + 16 waking hours, and the night that ends the horizon.
    expect(sleepCapacity(2.5 * DAY_SECONDS, S, 12 * H)).toEqual({ wakingSecondsPerSlot: 36 * H, nightsPerSlot: 3 });
    // Half a day from bedtime: all night and four waking hours.
    expect(sleepCapacity(12 * H, S, 16 * H)).toEqual({ wakingSecondsPerSlot: 4 * H, nightsPerSlot: 1 });
  });

  it('changes nothing at 0', () => {
    for (const horizon of [0, H, 15 * H, DAY_SECONDS, 2.5 * DAY_SECONDS, 30 * DAY_SECONDS]) {
      expect(sleepCapacity(horizon, S, 0)).toEqual(sleepCapacity(horizon, S));
    }
  });

  it('is 0 without sleep, and with it any time of day, the night included', () => {
    expect(wakeOffsetOf(5 * H, 0)).toBe(0);
    expect(wakeOffsetOf(0, S)).toBe(0);
    expect(wakeOffsetOf(5 * H, S)).toBe(5 * H);
    expect(wakeOffsetOf(20 * H, S)).toBe(20 * H);
    expect(() => wakeOffsetOf(DAY_SECONDS, S)).toThrow(/wake offset/);
    expect(() => wakeOffsetOf(Infinity, S)).toThrow(/wake offset/);
  });
});

describe('a plan that starts in the night', () => {
  const S = 8 * H;
  it('budgets from the first wake-up, without the night it starts in', () => {
    // Twenty hours awake, three days: four hours of night, then 16 + 16 + 16 waking hours and two nights.
    expect(sleepCapacity(3 * DAY_SECONDS, S, 20 * H)).toEqual({ wakingSecondsPerSlot: 48 * H, nightsPerSlot: 2 });
    // A horizon that ends before the wake-up has nothing in it but T+0.
    expect(sleepCapacity(3 * H, S, 20 * H)).toEqual({ wakingSecondsPerSlot: 0, nightsPerSlot: 0 });
  });

  it('offers each launch at T+0, charged for what follows the wake-up', () => {
    const variants = startVariants([opt(1), opt(10), opt(24), opt(100)], S, 20 * H, 3 * DAY_SECONDS);
    expect(variants.map(v => [v.id, v.actualTime / H, v.nights, v.atStartSeconds! / H])).toEqual([
      ['x~start', 0, 0, 1],
      ['x~start', 6, 0, 10],
      ['x~start', 16, 1, 24],
    ]);
  });
});
