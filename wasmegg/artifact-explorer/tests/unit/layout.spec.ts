// Laying a sleep plan out on real days (`lib/mission-optimizer/solver/SPEC.md` section 10): the per-day fit rows, the
// layout of each slot, the trimming of what does not fit, and the verifier every plan has to pass.

import { describe, expect, it } from 'vitest';
import { FIT_Q_CAP, daySchedule, fitCoefficient, fitQs } from 'lib/mission-optimizer/solver/days';
import { EXACT_PRECISION, evaluateCounts } from 'lib/mission-optimizer/solver/evaluator';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { assertVerified, solveWith } from 'lib/mission-optimizer/solver/solve';
import { DAY_SECONDS, type MilpModel, type MilpSolve } from 'lib/mission-optimizer/solver/types';
import { slotFault } from 'lib/mission-optimizer/solver/verify';
import {
  HOUR as H,
  SLEEP as S,
  WAKING as W,
  flownPerOption,
  groupCounts,
  layOutSlots,
  matricesOf,
  sleepOpt as opt,
  sleepProblem,
} from './spec-helpers';

const solve = await loadHighs();

// Solves the main MILP with its fit rows taken out. The night budget alone lets it plan more than the days hold, so
// the layout has something to trim.
const withoutFitRows: MilpSolve = (model, limits) => {
  if (!model.rowNames.some(n => n.startsWith('fit_'))) return solve(model, limits);
  const keep = model.rowNames.map((n, r) => (n.startsWith('fit_') ? -1 : r)).filter(r => r >= 0);
  const offsets: number[] = [];
  const indices: number[] = [];
  const values: number[] = [];
  for (const r of keep) {
    offsets.push(indices.length);
    const end = r + 1 < model.rowCount ? model.offsets[r + 1] : model.indices.length;
    for (let i = model.offsets[r]; i < end; i++) {
      indices.push(model.indices[i]);
      values.push(model.values[i]);
    }
  }
  const stripped: MilpModel = {
    ...model,
    rowCount: keep.length,
    rowNames: keep.map(r => model.rowNames[r]),
    rowLower: Float64Array.from(keep.map(r => model.rowLower[r])),
    rowUpper: Float64Array.from(keep.map(r => model.rowUpper[r])),
    offsets: Int32Array.from(offsets),
    indices: Int32Array.from(indices),
    values: Float64Array.from(values),
  };
  return solve(stripped, limits);
};

// Launch times in hours, rounded to the thousandth.
function hoursOf(slot: { launchAt: number }[]): number[] {
  return slot.map(l => Math.round((l.launchAt / H) * 1000) / 1000);
}

describe('fit-row coefficients', () => {
  // x is the launch's share of the 16-hour waking window.
  it('are floor((q+1)x)/q for a daytime launch', () => {
    // 5.88 hours: x = 0.3675, and 3x = 1.1025 at q = 2. A weight of 1/2 allows two a day.
    expect(fitCoefficient(5.88 * H, 0, W, 2)).toBe(0.5);
    // 10.8 hours: x = 0.675, and 2x = 1.35 at q = 1. Each launch takes a whole window.
    expect(fitCoefficient(10.8 * H, 0, W, 1)).toBe(1);
    // 4 hours: x = 0.25, and 3x < 1 at q = 2.
    expect(fitCoefficient(4 * H, 0, W, 2)).toBe(0);
  });

  it('are x itself where (q+1)x is whole, or within 1e-9 of it', () => {
    // 4 hours at q = 3: 4x = 1 exactly.
    expect(fitCoefficient(4 * H, 0, W, 3)).toBe(0.25);
    // A third of a window with float noise: 3x = 1 + 1e-12 counts as whole.
    const third = (W / 3) * (1 + 1e-12);
    expect(fitCoefficient(third, 0, W, 2)).toBe(third / W);
    // Outside the tolerance the floor applies: 3x = 1.001 floors to 1, over q = 2.
    expect(fitCoefficient((W / 3) * 1.001, 0, W, 2)).toBe(0.5);
  });

  it('are the m - 1 whole windows an overnight launch of m nights flies through', () => {
    expect(fitCoefficient(0, 1, W, 2)).toBe(0);
    expect(fitCoefficient(16 * H, 2, W, 2)).toBe(1);
    expect(fitCoefficient(32 * H, 3, W, 5)).toBe(2);
  });

  it('are 0 for a zero-second daytime launch', () => {
    expect(fitCoefficient(0, 0, W, 4)).toBe(0);
  });

  it('come in one row per distinct floor(W / seconds) among the daytime classes, capped at FIT_Q_CAP', () => {
    const seconds = [5.88 * H, 10.8 * H, 0, 1000, 100, 5.9 * H];
    const nights = [0, 0, 0, 1, 0, 0];
    expect(fitQs(seconds, nights, W)).toEqual([1, 2, FIT_Q_CAP]);
    // A launch longer than the window writes no row.
    expect(fitQs([17 * H], [0], W)).toEqual([]);
  });

  it('are only in the MILP when the problem carries a sleep window', () => {
    const problem = sleepProblem([opt(5.88), opt(0, 1)], 24 * DAY_SECONDS);
    const fitRows = (p: typeof problem) => matricesOf(p).milp.rowNames.filter(n => n.startsWith('fit_'));
    expect(fitRows(problem)).toEqual(['fit_k0_q2', 'fit_k1_q2', 'fit_k2_q2']);
    expect(fitRows({ ...problem, sleep: undefined })).toEqual([]);
  });
});

describe('the day schedule', () => {
  it('splits a horizon into nights, waking windows and the waking seconds of a partial last day', () => {
    expect(daySchedule({ sleepSeconds: S, horizonSeconds: 24 * DAY_SECONDS }, 24 * W, 24)).toMatchObject({
      nights: 24,
      windows: 24,
      tailSeconds: 0,
    });
    expect(daySchedule({ sleepSeconds: S, horizonSeconds: 2.5 * DAY_SECONDS }, 2 * W + 12 * H, 2)).toMatchObject({
      nights: 2,
      windows: 3,
      tailSeconds: 12 * H,
    });
    expect(daySchedule({ sleepSeconds: S, horizonSeconds: 10 * H }, 10 * H, 0)).toMatchObject({
      nights: 0,
      windows: 1,
      tailSeconds: 10 * H,
    });
  });

  it('never holds more than the horizon does, whatever the time and night budgets say', () => {
    const day = daySchedule({ sleepSeconds: S, horizonSeconds: 2 * DAY_SECONDS }, 10 * W, 5);
    expect(day.nights).toBe(2);
    expect(day.tailSeconds).toBe(0);
  });
});

describe('the verifier', () => {
  const sleep = { sleepSeconds: S, horizonSeconds: 2 * DAY_SECONDS };
  const at = (launchAt: number, wakingSeconds: number, nights = 0) => ({ launchAt, wakingSeconds, nights });

  it('accepts launches at bedtime and a landing on the horizon', () => {
    expect(slotFault([at(0, 10 * H), at(10 * H, 6 * H), at(W, 0, 1), at(DAY_SECONDS, 16 * H)], sleep)).toBeNull();
    // Two nights and 20 waking hours from 12:00 on day 0: 4 hours before bed and 16 through day 1, so it lands at
    // wake-up on day 2.
    expect(slotFault([at(12 * H, 20 * H, 2)], { sleepSeconds: S, horizonSeconds: 3 * DAY_SECONDS })).toBeNull();
    expect(slotFault([], sleep)).toBeNull();
  });

  it('rejects a launch while asleep', () => {
    expect(slotFault([at(W + 1, 0, 1)], sleep)).toMatch(/after bedtime/);
  });

  it('rejects a launch before the previous one frees the slot, overnight time included', () => {
    expect(slotFault([at(0, 10 * H), at(10 * H - 1, H)], sleep)).toMatch(/overlaps/);
    // A short ship launched at bedtime holds the slot until wake-up.
    expect(slotFault([at(W, 0, 1), at(DAY_SECONDS - 1, H)], sleep)).toMatch(/overlaps/);
  });

  it('rejects a block ending past the horizon', () => {
    expect(slotFault([at(DAY_SECONDS + W, 0, 1)], sleep)).toBeNull();
    expect(slotFault([at(DAY_SECONDS + W, 1, 1)], sleep)).toMatch(/past the/);
  });

  it('tolerates float noise up to a microsecond', () => {
    expect(slotFault([at(0, 10 * H), at(10 * H - 1e-7, H)], sleep)).toBeNull();
    expect(slotFault([at(0, 10 * H), at(10 * H - 1e-5, H)], sleep)).toMatch(/overlaps/);
  });
});

describe('laying a plan out', () => {
  it('trims 65 daytime launches of 5.88 hours in 24 days to the two a day that fit, and keeps every night', () => {
    const problem = sleepProblem([opt(5.88), opt(0, 1)], 24 * DAY_SECONDS);
    const { laid, allocation } = layOutSlots(problem, [65, 24], solve);
    expect(allocation).toEqual([48 * 3, 24 * 3]);
    expect(laid.stats.launchesTrimmed).toBe(17 * 3);
    expect(laid.stats.overnightTrimmed).toBe(0);
    for (const slot of laid.calendar) {
      expect(slot).toHaveLength(48 + 24);
      expect(slotFault(slot, problem.sleep!)).toBeNull();
      // Day 0: two ships, then the short one at bedtime.
      expect(hoursOf(slot.slice(0, 3))).toEqual([0, 5.88, 16]);
    }
  });

  it('re-times 10.8-hour daytime launches so that two fit a day, the second landing in the night', () => {
    // Without re-timing, one fits a waking window: ten a slot, with four of the fourteen left over. Re-timed, each
    // day's second launch goes up at 10:48, while the player is awake, and lands in the night. That frees whole days
    // at the end for the other four (SPEC.md section 14).
    const problem = sleepProblem([opt(10.8)], 10 * DAY_SECONDS);
    const { laid } = layOutSlots(problem, [14], solve);
    expect(laid.counts).toEqual([42]);
    expect(laid.stats.launchesTrimmed).toBe(0);
    for (const slot of laid.calendar) {
      expect(hoursOf(slot)).toEqual(Array.from({ length: 14 }, (_, i) => Math.floor(i / 2) * 24 + (i % 2) * 10.8));
      expect(slotFault(slot, problem.sleep!)).toBeNull();
    }
  });

  it('sends zero-second overnight launches at bedtime, one a night', () => {
    const result = solveWith(sleepProblem([opt(0, 1)], 3 * DAY_SECONDS), solve, undefined, { report: true });
    expect(result.allocation).toEqual([9]);
    for (const slot of result.calendar!) expect(hoursOf(slot)).toEqual([16, 40, 64]);
  });

  it('flies launches end to end when the horizon is less than a day', () => {
    const result = solveWith(sleepProblem([opt(3)], 10 * H), solve);
    expect(result.allocation).toEqual([9]);
    for (const slot of result.calendar!) expect(hoursOf(slot)).toEqual([0, 3, 6]);
  });

  it('launches on a partial last day only what lands within its waking hours', () => {
    const problem = sleepProblem([opt(10.8)], 2.5 * DAY_SECONDS);
    const result = solveWith(problem, solve);
    expect(result.allocation).toEqual([9]);
    for (const slot of result.calendar!) expect(hoursOf(slot)).toEqual([0, 24, 48]);
  });

  it('lays an overnight ship of 20 waking hours out around 6-hour daytime ships', () => {
    // The overnight ship needs at least 4 waking hours before bed and at most 16 after, so a slot can fly it each
    // night only if every day splits around it.
    const problem = sleepProblem([opt(20, 1, 3), opt(6, 0, 1)], 4 * DAY_SECONDS);
    const result = solveWith(problem, solve, undefined, { report: true });
    for (const slot of result.calendar!) expect(slotFault(slot, problem.sleep!)).toBeNull();
    expect(flownPerOption(result)).toEqual(result.allocation);
  });
});

describe('trimming', () => {
  it('drops the launches that cost the plan least', () => {
    // Two 10.8-hour launches in one class. One yields twice as much for twice the fuel, so neither dominates. Ten
    // days hold twenty a slot, two a day, so twelve of each a slot is four too many.
    const problem = sleepProblem([opt(10.8, 0, 2, 2), opt(10.8, 0, 1, 1)], 10 * DAY_SECONDS);
    expect(matricesOf(problem).layout.classes).toBe(1);
    const { laid, allocation } = layOutSlots(problem, [12, 12], solve);
    expect(laid.stats.launchesTrimmed).toBe(12);
    expect(allocation).toEqual([36, 24]);
  });

  it('leaves the solver reporting the trimmed plan, and its probability', () => {
    const problem = sleepProblem([opt(5.88), opt(0, 1)], 24 * DAY_SECONDS);
    const result = solveWith(problem, withoutFitRows, undefined, { report: true });
    // The night budget alone plans 65 a slot; the layout keeps 48.
    expect(result.layoutStats!.launchesTrimmed).toBe(17 * 3);
    expect(result.allocation).toEqual([144, 72]);
    expect(flownPerOption(result)).toEqual(result.allocation);
    const model = buildModel(problem);
    const [score] = evaluateCounts(model, groupCounts(model, result.allocation), EXACT_PRECISION).scores;
    expect(result.reported!.jointProbability).toBe(-Math.expm1(-score));
  });
});

describe('only verified plans leave the solver', () => {
  const problem = sleepProblem([opt(5.88), opt(0, 1)], 4 * DAY_SECONDS);
  // With every plan worth the same, nothing here depends on which launch is trimmed.
  const judge = () => 0;

  it('trims a slot the verifier rejects and lays it out again until it passes', () => {
    // A verifier that allows five launches in a slot. Each slot starts with 12.
    const { laid } = layOutSlots(problem, [8, 4], solve, {
      judge,
      verify: (launches, sleep) => (launches.length > 5 ? 'too many' : slotFault(launches, sleep)),
    });
    expect(laid.stats.verifierRetries).toBe(7 * 3);
    for (const slot of laid.calendar) expect(slot).toHaveLength(5);
  });

  it('throws when a slot fails verification even when empty', () => {
    expect(() => layOutSlots(problem, [8, 4], solve, { judge, verify: () => 'never' })).toThrow(
      /fails verification with nothing left/
    );
  });

  it('throws on a calendar that overlaps, miscounts the allocation or misstates a duration', () => {
    const result = solveWith(problem, solve);
    const model = buildModel(problem);
    expect(() => assertVerified(problem, model, result.allocation, result.calendar!)).not.toThrow();
    const overlap = result.calendar!.map(slot => slot.map(l => ({ ...l })));
    overlap[0][1].launchAt = overlap[0][0].launchAt + 1;
    expect(() => assertVerified(problem, model, result.allocation, overlap)).toThrow(/overlaps/);
    const miscounted = result.calendar!.map(slot => slot.slice(1));
    expect(() => assertVerified(problem, model, result.allocation, miscounted)).toThrow(/allocated/);
    const relabelled = result.calendar!.map(slot => slot.map(l => ({ ...l, wakingSeconds: 0 })));
    expect(() => assertVerified(problem, model, result.allocation, relabelled)).toThrow(/times option/);
  });

  it('falls back to the greedy placement when the layout MILP has no incumbent', () => {
    const noIncumbent: MilpSolve = model => ({
      status: 'unknown',
      objective: 0,
      columnValues: new Float64Array(model.columnCount),
    });
    // Ten 5.88-hour ships a slot where four days hold eight: the greedy places eight, then calls the MILP.
    const { laid, allocation } = layOutSlots(problem, [10, 4], noIncumbent, { judge });
    expect(laid.stats.layoutSolves).toBe(3);
    expect(allocation).toEqual([24, 12]);
    for (const slot of laid.calendar) expect(slotFault(slot, problem.sleep!)).toBeNull();
  });

  it('re-solves a layout that over-fills a day with the margin, then repairs it', () => {
    // Every integer column at its bound puts two 5.88-hour and five 3-hour ships on each day, far too many. The
    // re-solve with the margin returns the same, so the repair has to run.
    const overFull: MilpSolve = model => ({
      status: 'feasible',
      objective: 0,
      columnValues: Float64Array.from(model.columnUpper, (u, j) => (model.columnIsInteger[j] ? u : 0)),
    });
    // The longer ship yields twice as much, so neither prunes the other.
    const mixed = sleepProblem([opt(5.88, 0, 2), opt(3), opt(0, 1)], 4 * DAY_SECONDS);
    const { laid } = layOutSlots(mixed, [10, 10, 4], overFull, { judge });
    expect(laid.stats.marginResolves).toBe(3);
    expect(laid.stats.layoutSolves).toBe(6);
    for (const slot of laid.calendar) expect(slotFault(slot, mixed.sleep!)).toBeNull();
  });
});

describe('a problem without a sleep window', () => {
  it('has a calendar with each slot back to back, and no layout statistics', () => {
    // A night budget (SPEC.md section 9) but no sleep window to time the nights by. The calendar then runs each slot
    // end to end in waking seconds (SPEC.md section 12).
    const problem = { ...sleepProblem([opt(5.88), opt(0, 1)], 4 * DAY_SECONDS), sleep: undefined };
    const result = solveWith(problem, solve, undefined, { report: true });
    expect(result.layoutStats).toBeUndefined();
    expect(Object.keys(result).sort()).toEqual(['allocation', 'calendar', 'craftSplit', 'reported']);
    expect(flownPerOption(result)).toEqual(result.allocation);
    for (const slot of result.calendar!) {
      let at = 0;
      for (const l of slot) {
        expect(l.launchAt).toBe(at);
        expect(l.doubled).toBe(false);
        at += l.wakingSeconds;
      }
      expect(at).toBeLessThanOrEqual(problem.timeCapacityPerSlot);
    }
  });

  it('is not what a malformed sleep window falls back to: that throws', () => {
    const malformed = { sleep: { sleepSeconds: NaN, horizonSeconds: DAY_SECONDS } };
    expect(() => buildModel(sleepProblem([opt(1)], DAY_SECONDS, malformed))).toThrow(/sleep window/);
  });
});
