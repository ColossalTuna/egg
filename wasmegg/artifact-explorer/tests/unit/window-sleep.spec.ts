// The 2x capacity window together with a sleep window (`lib/mission-optimizer/solver/SPEC.md` sections 13 to 16): the
// window rows, the twin each doubled group is demoted to, the doubled-first layout, and the demotion of what still
// misses the window. Every calendar here is small enough to check by hand: 16 waking hours, then 8 of sleep.

import { describe, expect, it } from 'vitest';
import { capacityVariants } from 'lib/mission-optimizer/capacity';
import { lastWakingInstant, leastWakingIn, windowShape } from 'lib/mission-optimizer/solver/days';
import { EXACT_PRECISION, evaluateCounts } from 'lib/mission-optimizer/solver/evaluator';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { assertVerified, solveWith } from 'lib/mission-optimizer/solver/solve';
import { DAY_SECONDS, normalizeProblem, type PlanProblem } from 'lib/mission-optimizer/solver/types';
import { slotFault } from 'lib/mission-optimizer/solver/verify';
import type { CapacityVariant, LaunchOption } from 'lib/mission-optimizer/types';
import {
  HOUR as H,
  SLEEP as S,
  WAKING as W,
  classRow,
  groupCounts,
  layOutSlots,
  matricesOf,
  sleepOpt as opt,
  sleepProblem,
  steeringLogJoint,
} from './spec-helpers';

const solve = await loadHighs();

// `options`, already split by sleep, with their doubled copies for a 2x window of `window` seconds.
const doubles = (options: LaunchOption[], window: number): LaunchOption[] => [...capacityVariants(options, window)];

const problemOf = (options: LaunchOption[], horizon: number, window?: number, over: Partial<PlanProblem> = {}) =>
  sleepProblem(options, horizon, { ...(window !== undefined && { eventWindowSeconds: window }), ...over });

// `perSlot` for `layOutSlots`: `launches` of each option its filter matches, and none of the others.
const perSlotOf = (options: LaunchOption[], ...picks: [launches: number, filter: Partial<LaunchOption>][]) =>
  options.map(option => {
    const pick = picks.find(([, filter]) =>
      Object.entries(filter).every(([key, value]) => option[key as keyof LaunchOption] === value)
    );
    return pick ? pick[0] : 0;
  });

// Lays the slots out and holds the calendar to the check every solved plan has to pass.
function laidOut(problem: PlanProblem, perSlot: number[]) {
  const result = layOutSlots(problem, perSlot, solve);
  expect(() => assertVerified(problem, result.model, result.allocation, result.laid.calendar)).not.toThrow();
  return result;
}

// Each slot as [hours from wake-up on day 0, doubled] pairs, hours rounded to the thousandth.
function shape(calendar: { launchAt: number; doubled: boolean }[][]) {
  return calendar.map(slot => slot.map(l => [Math.round((l.launchAt / H) * 1000) / 1000, l.doubled]));
}

// A MILP row by name, each entry as [variant, waking hours, nights, coefficient].
function rowOf({ milp, layout }: ReturnType<typeof matricesOf>, name: string) {
  const { entries, upper } = classRow(milp, name);
  return {
    entries: entries
      .map(({ durationClass: c, value }) => [
        layout.classVariant[c],
        layout.classSeconds[c] / H,
        layout.classNights[c],
        value,
      ])
      .sort(),
    upper,
  };
}

const variantOf = (problem: PlanProblem, option: number) => problem.options[option].variant ?? 'normal';

describe('the window rows under sleep', () => {
  it('read the window up to the last waking instant before it closes', () => {
    expect(lastWakingInstant(10 * H, W)).toBe(10 * H);
    // Closing 20 hours in, four hours after bedtime: the last launch can go at bedtime.
    expect(lastWakingInstant(20 * H, W)).toBe(16 * H);
    expect(lastWakingInstant(30 * H, W)).toBe(30 * H);
    expect(lastWakingInstant(46 * H, W)).toBe(40 * H);
  });

  it('charge an event launch its waking seconds, and drop an overnight one when no night fits', () => {
    // A 5-hour daytime ship and a 20-hour one over a night (12 waking hours and 8 asleep). The window closes in the
    // night of day 0, with 16 waking hours and no whole night before that, so the overnight ship has no event column.
    const options = doubles([opt(5), opt(12, 1, 3)], 20 * H);
    const matrices = matricesOf(problemOf(options, 2 * DAY_SECONDS, 20 * H));
    const { model, layout } = matrices;
    expect(model.eventWindowBudget).toBe(16 * H);
    expect(rowOf(matrices, 'window_k0')).toEqual({ entries: [['event', 5, 0, 5 * H]], upper: 16 * H });
    // Only the overnight event copy is dropped.
    expect(model.groups.map(g => [g.timeSeconds / H, g.nights, g.variant]).sort()).toEqual(
      [
        [5, 0, 'event'],
        [5, 0, 'normal'],
        [5, 0, 'overhang'],
        [12, 1, 'normal'],
        [12, 1, 'overhang'],
      ].sort()
    );
    // Three 5-hour event launches fit 16 hours: three a slot, nine for the group.
    const event = model.groups.findIndex(g => g.variant === 'event');
    expect(layout.classCap[layout.classOf[event]]).toBe(3);
    expect(model.groups[event].cap).toBe(9);
  });

  it('count the nights of an overnight event launch: two 20-hour ships fit a 54-hour window', () => {
    const { model, layout } = matricesOf(problemOf(doubles([opt(12, 1)], 54 * H), 4 * DAY_SECONDS, 54 * H));
    const event = model.groups.findIndex(g => g.variant === 'event');
    // The 38 waking hours alone would allow three.
    expect(layout.classCap[layout.classOf[event]]).toBe(2);
  });
});

describe('what a window holds under sleep, day by day (SPEC.md section 14)', () => {
  it('is whole nights, waking seconds and a partial day, up to the last waking instant', () => {
    // Closing at wake-up on day 2: two nights and two waking windows.
    expect(windowShape(48 * H, W)).toEqual({ latest: 48 * H, nights: 2, waking: 32 * H, partial: 0 });
    // Closing in the night of day 0, so read as bedtime: no night and one whole waking window.
    expect(windowShape(20 * H, W)).toEqual({ latest: 16 * H, nights: 0, waking: 16 * H, partial: 16 * H });
    // Closing six hours into day 1: one night, a whole waking window and six hours.
    expect(windowShape(30 * H, W)).toEqual({ latest: 30 * H, nights: 1, waking: 22 * H, partial: 6 * H });
  });

  it('bounds the event launches in one row each for waking seconds, nights and the per-day fit', () => {
    // A 48-hour window holds 32 waking hours: 32 one-hour event launches, sixteen a waking window, and a short ship
    // at each of two bedtimes.
    const matrices = matricesOf(problemOf(doubles([opt(1), opt(0, 1)], 48 * H), 4 * DAY_SECONDS, 48 * H));
    const { model, layout } = matrices;
    expect([model.eventWindowBudget, model.eventWindowNights, model.eventWindowPartial]).toEqual([32 * H, 2, 0]);
    expect(rowOf(matrices, 'window_k0')).toEqual({ entries: [['event', 1, 0, H]], upper: 32 * H });
    expect(rowOf(matrices, 'windownight_k0')).toEqual({ entries: [['event', 0, 1, 1]], upper: 2 });
    // Sixteen one-hour launches fill each of the two waking windows. The bedtime launch flies through none.
    expect(rowOf(matrices, 'windowfit_k0_q16')).toEqual({ entries: [['event', 1, 0, 1 / 16]], upper: 2 });
    const event = model.groups.findIndex(g => g.variant === 'event' && g.nights === 0);
    expect(layout.classCap[layout.classOf[event]]).toBe(32);
  });

  it('counts nothing for a partial day too short for the launch', () => {
    // Closing six hours into day 1: a 10-hour event launch fits the whole waking window and not the six hours.
    const matrices = matricesOf(problemOf(doubles([opt(10)], 30 * H), 3 * DAY_SECONDS, 30 * H));
    expect(rowOf(matrices, 'windowfit_k0_q1')).toEqual({ entries: [['event', 10, 0, 1]], upper: 1 });
  });

  it('charges a doubled launch the fewest waking seconds it can hold its slot for from inside the window', () => {
    // A ship of 32 waking hours over three nights holds its slot for 56 hours. Of those, 32 are waking when it goes up
    // at bedtime and 40 when it goes up at wake-up. A 1-hour window has only the wake-up in it.
    expect(leastWakingIn(56 * H, H, W)).toBe(40 * H);
    expect(leastWakingIn(56 * H, 48 * H, W)).toBe(32 * H);
    // A daytime launch holds its own seconds whenever it goes up.
    expect(leastWakingIn(5 * H, H, W)).toBe(5 * H);
    const { layout } = matricesOf(problemOf(doubles([opt(32, 3, 9)], H), 3 * DAY_SECONDS, H));
    const charge = (variant: CapacityVariant) => layout.classCharge[layout.classVariant.indexOf(variant)] / H;
    expect(charge('normal')).toBe(32);
    expect(charge('overhang')).toBeCloseTo(40, 6);
    expect(charge('overhang')).toBeLessThanOrEqual(40);
  });

  it('changes nothing for sleep without doubled launches, or for a window without sleep', () => {
    const sleepOnly = matricesOf(problemOf([opt(32, 3, 9), opt(5)], 3 * DAY_SECONDS)).layout;
    expect(sleepOnly.classCharge).toEqual(sleepOnly.classSeconds);
    const windowOnly = matricesOf({
      ...problemOf(doubles([opt(5)], 30 * H), 3 * DAY_SECONDS, 30 * H),
      sleep: undefined,
      nightsPerSlot: undefined,
    });
    expect(windowOnly.model.eventWindowBudget).toBe(30 * H);
    expect(windowOnly.layout.classCharge).toEqual(windowOnly.layout.classSeconds);
    const names = windowOnly.milp.rowNames;
    expect(names.some(n => n.startsWith('windownight_') || n.startsWith('windowfit_'))).toBe(false);
  });
});

describe('the twin a doubled group is flown as', () => {
  it('is its own normal copy', () => {
    const options = doubles([opt(5)], 10 * H);
    const model = buildModel(problemOf(options, DAY_SECONDS, 10 * H));
    for (const grp of model.groups) {
      if (grp.variant === 'normal') expect(grp.twin).toBe(-1);
      else expect(model.groups[grp.twin].members).toEqual([options.findIndex(o => o.variant === 'normal')]);
    }
  });

  it('is the normal group that dominates it, when dominance pruned the copy itself', () => {
    // The 8-hour ship drops the same in less time, so it prunes the 10-hour one's normal copy.
    const slow = opt(10);
    const fast = opt(8);
    const options = [slow, doubles([slow], 0.5 * H).find(o => o.variant === 'overhang')!, fast];
    expect(options[1].variant).toBe('overhang');
    const model = buildModel(problemOf(options, DAY_SECONDS, 0.5 * H));
    expect(model.groups.map(g => g.members[0]).sort()).toEqual([1, 2]);
    const overhang = model.groups.find(g => g.variant === 'overhang')!;
    expect(model.groups[overhang.twin].members).toEqual([2]);
  });

  it('is -1 when the menu has no normal copy, and then a launch that misses the window is trimmed', () => {
    const options = doubles([opt(10)], 30 * H).filter(o => o.variant !== 'normal');
    const problem = problemOf(options, 3 * DAY_SECONDS, 30 * H);
    const { model, laid } = laidOut(problem, [2, 1]);
    expect(model.groups.every(g => g.twin === -1)).toBe(true);
    expect(laid.stats).toMatchObject({ launchesTrimmed: 3, launchesDemoted: 0 });
    for (const slot of shape(laid.calendar))
      expect(slot).toEqual([
        [0, true],
        [24, true],
      ]);
  });
});

describe('laying a window out on real days', () => {
  it('sends doubled launches first, back to back, then the rest, when the window closes mid-day', () => {
    // A 3-hour ship, a 10-hour window, two days. Per slot three event launches and the overhang: 0, 3, 6, 9.
    const problem = problemOf(doubles([opt(3)], 10 * H), 2 * DAY_SECONDS, 10 * H);
    const { laid } = laidOut(problem, [6, 3, 1]);
    for (const slot of shape(laid.calendar)) {
      expect(slot).toEqual([
        [0, true],
        [3, true],
        [6, true],
        [9, true],
        [12, false],
        [24, false],
        [27, false],
        [30, false],
        [33, false],
        [36, false],
      ]);
    }
    expect(laid.stats).toMatchObject({ launchesTrimmed: 0, launchesDemoted: 0 });
  });

  it('makes the last launch before bed the overhang when the window closes in the night', () => {
    // Bedtime is at 16:00 and the window closes at 20:00. Three 5-hour event launches, then a short overnight ship as
    // the overhang. Doubled, it takes off as soon as its day allows, at 15:00; at 1x, on day 1, it waits for bedtime.
    const options = [...doubles([opt(5)], 20 * H), ...doubles([opt(0, 1)], 20 * H)];
    const problem = problemOf(options, 2 * DAY_SECONDS, 20 * H);
    const perSlot = perSlotOf(
      options,
      [3, { nights: 0, variant: 'event' }],
      [3, { nights: 0, variant: 'normal' }],
      [1, { nights: 1, variant: 'overhang' }],
      [1, { nights: 1, variant: 'normal' }]
    );
    const { laid } = laidOut(problem, perSlot);
    for (const slot of laid.calendar) {
      expect(shape([slot])[0]).toEqual([
        [0, true],
        [5, true],
        [10, true],
        [15, true],
        [24, false],
        [29, false],
        [34, false],
        [40, false],
      ]);
      expect(variantOf(problem, slot[3].option)).toBe('overhang');
      expect(slot[3].nights).toBe(1);
    }
  });

  it('sends an overnight doubled ship early enough to make a 3-hour window', () => {
    // Two 1-hour event launches at 0:00 and 1:00, then a 48-hour ship (32 waking hours over two nights) as the
    // overhang at 2:00, landing at 2:00 on day 2.
    const options = [...doubles([opt(32, 2, 9)], 3 * H), ...doubles([opt(1)], 3 * H)];
    const problem = problemOf(options, 3 * DAY_SECONDS, 3 * H);
    const perSlot = perSlotOf(options, [1, { nights: 2, variant: 'overhang' }], [2, { nights: 0, variant: 'event' }]);
    const { laid } = laidOut(problem, perSlot);
    for (const slot of laid.calendar) {
      expect(shape([slot])[0]).toEqual([
        [0, true],
        [1, true],
        [2, true],
      ]);
      expect(slot[2].nights).toBe(2);
    }
  });

  it('holds a 1x launch back when flying it first would push a doubled ship past the window', () => {
    // A doubled 48-hour ship (32 waking hours over two nights), a 5-hour ship at 1x and a 3-hour window. Flown first,
    // the 5-hour ship would delay the doubled one to 5:00, so it goes on day 2.
    const options = [...doubles([opt(32, 2, 9)], 3 * H), ...doubles([opt(5)], 3 * H)];
    const problem = problemOf(options, 3 * DAY_SECONDS, 3 * H);
    const perSlot = perSlotOf(options, [1, { nights: 2, variant: 'overhang' }], [1, { nights: 0, variant: 'normal' }]);
    const { laid } = laidOut(problem, perSlot);
    for (const slot of shape(laid.calendar))
      expect(slot).toEqual([
        [0, true],
        [48, false],
      ]);
    expect(laid.stats.launchesDemoted).toBe(0);
  });

  it('gives overnight doubled ships the first nights when the window spans two', () => {
    // A 20-hour ship (12 waking hours over one night) every night of four days. A doubled one takes off at wake-up. A
    // 1x one takes off at 4:00, the latest that still lands at the next wake-up. The 54-hour window takes the first
    // three, at hours 0, 24 and 48; the fourth, at hour 76, flies 1x.
    const options = doubles([opt(12, 1)], 54 * H);
    const problem = problemOf(options, 4 * DAY_SECONDS, 54 * H);
    const perSlot = options.map(o => (o.variant === 'event' ? 2 : 1));
    const { laid } = laidOut(problem, perSlot);
    for (const slot of laid.calendar) {
      expect(shape([slot])[0]).toEqual([
        [0, true],
        [24, true],
        [48, true],
        [76, false],
      ]);
      expect(slot.map(l => variantOf(problem, l.option))).toEqual(['event', 'event', 'overhang', 'normal']);
    }
    expect(laid.stats.launchesDemoted).toBe(0);
  });

  it('demotes a doubled launch that misses the window to its normal twin instead of dropping it', () => {
    // 10-hour ships fit one a waking window, so they go at hours 0, 24 and 48. Three doubled ones a slot are planned,
    // two event launches and the overhang, and only two go up inside the 30-hour window.
    const options = doubles([opt(10)], 30 * H);
    const problem = problemOf(options, 3 * DAY_SECONDS, 30 * H);
    const { model, laid } = laidOut(problem, [0, 2, 1]);
    expect(laid.stats).toMatchObject({ launchesTrimmed: 0, launchesDemoted: 3 });
    for (const slot of shape(laid.calendar))
      expect(slot).toEqual([
        [0, true],
        [24, true],
        [48, false],
      ]);
    const normal = model.groups.findIndex(g => g.variant === 'normal');
    expect(laid.counts[normal]).toBe(3);
    expect(laid.counts.reduce((a, b) => a + b, 0)).toBe(9);
  });

  it('demotes the doubled launch whose loss costs the plan least', () => {
    // Two 10-hour ships in one class: X yields twice what Y does for twice the fuel, so neither prunes the other. Each
    // slot has an X and a Y event launch and an X overhang, and one of the three misses the window. Demoting Y costs
    // one B and demoting either X two.
    const x = opt(10, 0, 2, 2);
    const y = opt(10, 0, 1, 1);
    const options = doubles([x, y], 30 * H);
    const problem = problemOf(options, 3 * DAY_SECONDS, 30 * H);
    const find = (id: string) => options.findIndex(o => o.id === id);
    const perSlot = perSlotOf(
      options,
      [1, { id: `${x.id}::event` }],
      [1, { id: `${y.id}::event` }],
      [1, { id: `${x.id}::overhang` }]
    );
    const { model, laid, allocation } = laidOut(problem, perSlot);
    expect(laid.stats.launchesDemoted).toBe(3);
    expect(allocation[find(`${x.id}::event`)]).toBe(3);
    expect(allocation[find(`${x.id}::overhang`)]).toBe(3);
    expect(allocation[find(y.id)]).toBe(3);
    expect(allocation[find(`${y.id}::event`)]).toBe(0);
    // The plan is better than with the X overhangs demoted.
    const judged = (alloc: number[]) => steeringLogJoint(model, groupCounts(model, alloc));
    const demotingX = allocation.slice();
    demotingX[find(`${x.id}::overhang`)] = 0;
    demotingX[find(x.id)] = 3;
    demotingX[find(`${y.id}::event`)] = 3;
    demotingX[find(y.id)] = 0;
    expect(judged(allocation)).toBeGreaterThan(judged(demotingX));
  });
});

describe('the layout the judge picks', () => {
  it('uses the rest of the day a doubled ship lands early on', () => {
    // An 18-hour ship over two nights holds its slot for 34 hours. To make a 1-hour window it goes at hour 0 and lands
    // at 10:00 on day 1, a night before its class says. That day still holds one of the four 5-hour launches.
    const options = [...doubles([opt(18, 2, 9)], H), ...doubles([opt(5)], H)];
    const problem = problemOf(options, 3 * DAY_SECONDS, H);
    const perSlot = perSlotOf(options, [1, { nights: 2, variant: 'overhang' }], [4, { nights: 0, variant: 'normal' }]);
    const { laid } = laidOut(problem, perSlot);
    expect(laid.stats).toMatchObject({ launchesTrimmed: 0, launchesDemoted: 0 });
    for (const slot of shape(laid.calendar)) {
      expect(slot[0]).toEqual([0, true]);
      expect(slot.filter(([at]) => (at as number) >= 34 && (at as number) < 40)).not.toEqual([]);
    }
  });

  it('keeps doubled launches inside the window even when another order packs more seconds', () => {
    // One waking day. Doubled first, ten 1-hour launches and a 5-hour ship fill fifteen hours. The three 5-hour ships
    // first would fill sixteen and push nine doubled launches out, worth two B each against a 5-hour ship's three.
    // The 5-hour ship goes up at 10:00, the window's last instant, so it is promoted to the slot's overhang, and the
    // 1-hour overhang before it becomes an event launch (SPEC.md section 16).
    const options = doubles([opt(1, 0, 1), opt(5, 0, 3)], 10 * H);
    const problem = problemOf(options, DAY_SECONDS, 10 * H);
    const perSlot = perSlotOf(
      options,
      [9, { actualTime: H, variant: 'event' }],
      [1, { actualTime: H, variant: 'overhang' }],
      [3, { actualTime: 5 * H, variant: 'normal' }]
    );
    const { laid } = laidOut(problem, perSlot);
    expect(laid.stats).toMatchObject({ launchesDemoted: 0, launchesPromoted: 3 });
    for (const slot of laid.calendar) {
      expect(slot.filter(l => l.doubled).length).toBe(11);
      for (const l of slot) expect(l.doubled).toBe(l.launchAt <= 10 * H);
      expect(slot.filter(l => variantOf(problem, l.option) === 'overhang').map(l => l.launchAt)).toEqual([10 * H]);
    }
  });
});

describe('balancing the slots under sleep', () => {
  it('moves launches off the busiest slot while that finishes the plan sooner', () => {
    // Fuel for three 10-hour ships over three days. One slot could fly all three, a day each; one in each slot
    // finishes the plan on the first day.
    const problem = problemOf([opt(10)], 3 * DAY_SECONDS, undefined, { fuelCapacity: 3 });
    const result = solveWith(problem, solve);
    expect(result.allocation).toEqual([3]);
    expect(shape(result.calendar!)).toEqual([[[0, false]], [[0, false]], [[0, false]]]);
  });

  it('keeps a moved doubled launch inside the window, and doubles a 1x launch moved into it', () => {
    const problem = problemOf(doubles([opt(10)], 30 * H), 3 * DAY_SECONDS, 30 * H, { fuelCapacity: 4 });
    const result = solveWith(problem, solve, undefined, { report: true });
    for (const slot of result.calendar!) {
      expect(slotFault(slot, problem.sleep!, problem.eventWindowSeconds)).toBeNull();
      for (const l of slot) expect(l.doubled).toBe(l.launchAt <= 30 * H);
    }
    const ends = result.calendar!.map(slot => {
      const last = slot.at(-1);
      return last ? last.launchAt + last.wakingSeconds + last.nights * S : 0;
    });
    // Four launches over three slots: no slot needs more than two, the second at the first wake-up after 10:00.
    expect(Math.max(...ends)).toBeLessThanOrEqual(DAY_SECONDS + 10 * H);
  });
});

describe('solving a window with sleep', () => {
  it('plans only the doubled launches that go up inside the window, and reports that plan', () => {
    const problem = problemOf(doubles([opt(10)], 30 * H), 3 * DAY_SECONDS, 30 * H);
    const result = solveWith(problem, solve, undefined, { report: true });
    // Three a slot, one a waking window. The window's own fit row holds the event launches to the one whole waking
    // window before hour 30 (SPEC.md section 14), so with the overhang the MILP plans two doubled a slot. Both go up
    // inside the window, and nothing is demoted.
    const byVariant = (v: string) =>
      result.allocation.reduce((a, n, i) => a + (variantOf(problem, i) === v ? n : 0), 0);
    expect(byVariant('normal')).toBe(3);
    expect(byVariant('event') + byVariant('overhang')).toBe(6);
    expect(result.layoutStats).toMatchObject({ launchesTrimmed: 0, launchesDemoted: 0 });
    for (const slot of result.calendar!) {
      expect(slotFault(slot, problem.sleep!, problem.eventWindowSeconds)).toBeNull();
      for (const l of slot) if (l.doubled) expect(l.launchAt).toBeLessThanOrEqual(30 * H);
    }
    const model = buildModel(problem);
    const counts = groupCounts(model, result.allocation);
    const [score] = evaluateCounts(model, counts, EXACT_PRECISION).scores;
    expect(result.reported!.jointProbability).toBe(-Math.expm1(-score));
    expect(result.layoutStats!.plannedLogJoint).toBe(steeringLogJoint(model, counts));
  });

  it('keeps a valid 2x window when the problem is normalized, and reads NaN as none', () => {
    const problem = problemOf([], 2 * DAY_SECONDS, 3600);
    expect(normalizeProblem(problem).eventWindowSeconds).toBe(3600);
    expect(normalizeProblem({ ...problem, eventWindowSeconds: NaN }).eventWindowSeconds).toBe(0);
  });
});

describe('a sleep problem without a 2x window', () => {
  const menu = () => [opt(5.88), opt(0, 1), opt(10.8, 0, 3, 2), opt(12, 1, 4, 3), opt(32, 2, 9, 5)];

  it('builds the same matrices for a zero window, normal variants, or doubled copies with no window', () => {
    const plain = matricesOf(problemOf(menu(), 4 * DAY_SECONDS));
    const asNormal = () => menu().map(o => ({ ...o, variant: 'normal' as const }));
    const withCopies = () => [...menu(), ...doubles(menu(), 10 * H).filter(o => o.variant !== 'normal')];
    const restated: [LaunchOption[], number | undefined][] = [
      [menu(), 0],
      [asNormal(), undefined],
      [asNormal(), 0],
      [withCopies(), undefined],
      [withCopies(), 0],
    ];
    for (const [options, window] of restated) {
      const other = matricesOf(problemOf(options, 4 * DAY_SECONDS, window));
      expect(other.milp).toEqual(plain.milp);
      expect(other.scale).toEqual(plain.scale);
    }
  });

  it('gets the same plan for a zero window as for an absent one, with no demotion count', () => {
    const options = menu();
    const absent = solveWith(problemOf(options, 4 * DAY_SECONDS), solve, undefined, { report: true });
    const zero = solveWith(problemOf(options, 4 * DAY_SECONDS, 0), solve, undefined, { report: true });
    expect(zero).toEqual(absent);
    expect(absent.layoutStats).toBeDefined();
    expect('launchesDemoted' in absent.layoutStats!).toBe(false);
  });
});
