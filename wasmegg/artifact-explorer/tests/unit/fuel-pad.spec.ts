// The fueling pad (`lib/mission-optimizer/solver/SPEC.md` section 18). All slots share one pad, which is empty at T+0
// and fuels one ship at a time for its fuel over the rate. In launch order, each launch goes up at least its own
// fueling time after the one before it. The arena implements the rule separately (`tests/arena/calendar.ts`), and the
// planner's verifier and the solver's calendars are checked against that copy.

import { describe, expect, it } from 'vitest';

import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { fuelTankOutputsPerMinute, fuelTankSizes } from 'lib';
import { fuelingRateOfLevel } from 'lib/mission-optimizer/fueling';
import { capacityVariants } from 'lib/mission-optimizer/capacity';
import { sleepVariants, startVariants } from 'lib/mission-optimizer/sleep';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import {
  DAY_SECONDS as D,
  normalizeProblem,
  padSecondsOf,
  type CalendarLaunch,
  type PlanProblem,
  type PlanResult,
} from 'lib/mission-optimizer/solver/types';
import { padFault, slotFault, startChain } from 'lib/mission-optimizer/solver/verify';
import type { LaunchOption } from 'lib/mission-optimizer/types';
import { calendarFaults } from '../arena/calendar';
import { PAD_EGGS_PER_MINUTE } from '../arena/instances';
import {
  HOUR as H,
  SLEEP as S,
  WAKING as W,
  craftArgs,
  craftProblem,
  makeOpt,
  matricesOf,
  seededRandom,
  sleepProblem,
} from './spec-helpers';

const M = 60;

const solve = await loadHighs();
const reportOn = (problem: PlanProblem) => solveWith(problem, solve, undefined, { report: true });

// One egg a second, so an option's fuel is its fueling time in seconds.
const RATE = 1;

const problemOf = (options: LaunchOption[], horizon: number, over: Partial<PlanProblem> = {}) =>
  craftProblem(options, { fuelCapacity: 1e9, timeCapacityPerSlot: horizon, fuelingRate: RATE, ...over });

// The same with a sleep window and a wake offset, the menu split the way `optimizeFull` splits it.
function sleepProblemOf(options: LaunchOption[], horizon: number, wake: number, over: Partial<PlanProblem> = {}) {
  const menu = [...sleepVariants(options, S), ...startVariants(options, S, wake, horizon)];
  return sleepProblem(
    [...capacityVariants(menu, over.eventWindowSeconds ?? 0)],
    horizon,
    { fuelCapacity: 1e9, fuelingRate: RATE, ...over },
    wake
  );
}

// Every launch of a calendar in launch order, with its fueling time.
function padOrder(problem: PlanProblem, calendar: CalendarLaunch[][]) {
  return calendar
    .flat()
    .map(l => ({ at: l.launchAt, pad: padSecondsOf(problem.options[l.option], problem.fuelingRate) }))
    .sort((a, b) => a.at - b.at || b.pad - a.pad);
}

// What the arena's calendar checker finds wrong with a plan.
function arenaFaults(problem: PlanProblem, { calendar, allocation }: PlanResult) {
  return calendarFaults(calendar, problem.options, allocation, {
    sleepSeconds: problem.sleep?.sleepSeconds ?? 0,
    horizonSeconds: problem.sleep?.horizonSeconds ?? problem.timeCapacityPerSlot,
    slots: problem.slots,
    eventWindowSeconds: problem.eventWindowSeconds ?? 0,
    ...(problem.sleep?.wakeOffsetSeconds !== undefined && { wakeOffsetSeconds: problem.sleep.wakeOffsetSeconds }),
    ...(problem.fuelingRate !== undefined && { fuelingRate: problem.fuelingRate }),
  });
}

describe('the fueling rate', () => {
  it('is the output of the tank level: 9T a minute at the 500T tank, a full tank in 6.67 to 55.56 minutes', () => {
    expect(fuelingRateOfLevel(7)! * 60).toBe(9e12);
    expect(fuelingRateOfLevel(3)! * 60).toBe(3e12);
    const fullTankMinutes = fuelTankSizes.map((size, level) => size / fuelingRateOfLevel(level)! / 60);
    [6.67, 16.67, 55.56, 33.33, 44.44, 50, 53.33, 55.56].forEach((minutes, level) =>
      expect(fullTankMinutes[level]).toBeCloseTo(minutes, 2)
    );
    expect(fuelTankOutputsPerMinute).toHaveLength(fuelTankSizes.length);
    for (const level of [-1, 8, 2.5]) expect(fuelingRateOfLevel(level)).toBeUndefined();
  });

  it('matches the arena’s own table', () => {
    expect(PAD_EGGS_PER_MINUTE).toEqual(fuelTankOutputsPerMinute);
  });

  it('fuels all of a launch’s eggs at one rate, and a doubled launch for as long as a 1x one', () => {
    expect(padSecondsOf({ actualFuel: 600 }, 2)).toBe(300);
    expect(padSecondsOf({ actualFuel: 600 }, undefined)).toBe(0);
    const [normal, , overhang] = capacityVariants([makeOpt(600, H, [['B', 1]])], 2 * H);
    expect(padSecondsOf(overhang, 2)).toBe(padSecondsOf(normal, 2));
  });

  it('stays absent when absent, and throws unless it is positive and finite', () => {
    const base = craftProblem([makeOpt(1, H, [['B', 1]])], { fuelCapacity: 1e9, timeCapacityPerSlot: D });
    expect('fuelingRate' in normalizeProblem(base)).toBe(false);
    expect(normalizeProblem({ ...base, fuelingRate: 3 }).fuelingRate).toBe(3);
    for (const bad of [0, -1, NaN, Infinity]) expect(() => normalizeProblem({ ...base, fuelingRate: bad })).toThrow();
  });
});

describe('the verifier with the fueling pad', () => {
  const pad = (launchAt: number, padSeconds: number) => ({ launchAt, padSeconds });

  it('rejects launches sent together, and a first launch sent before it is fueled', () => {
    expect(padFault([[pad(0, 0)], [pad(0, 0)], [pad(0, 0)]])).toBeNull();
    expect(padFault([[pad(600, 600)], [pad(600, 300)], []])).toMatch(/fueling pad/);
    expect(padFault([[pad(599, 600)], [], []])).toMatch(/fueling pad/);
    expect(padFault([[pad(600, 600)], [pad(900, 300)], [pad(1500, 600)]])).toBeNull();
  });

  it('lets a slot’s next ship fuel while the last one is still in the air', () => {
    // Slot 0 has its next ship fueled by the time the first lands 4 hours later, so it goes up at once.
    expect(padFault([[pad(600, 600), pad(600 + 4 * H, 600)], [pad(900, 300)], []])).toBeNull();
  });

  it('counts as the start chain the launches that go up back to back on the pad from T+0', () => {
    expect(startChain([[pad(600, 600)], [pad(900, 300)], [pad(1500, 600)]])).toEqual([[true], [true], [true]]);
    // The pad idles for a second before the third, which ends the chain.
    expect(startChain([[pad(600, 600)], [pad(900, 300)], [pad(1501, 600)]])).toEqual([[true], [true], [false]]);
    // Without the pad the chain is the launches at T+0.
    expect(startChain([[pad(0, 0), pad(60, 0)], [pad(0, 0)]])).toEqual([[true, false], [true]]);
  });

  it('allows the start chain in the night the plan starts in, and past a bedtime', () => {
    const night = { sleepSeconds: S, horizonSeconds: 2 * D, wakeOffsetSeconds: 20 * H };
    const ship = (launchAt: number, startChained?: boolean) => ({
      launchAt,
      wakingSeconds: H,
      nights: 0,
      ...(startChained !== undefined && { startChain: startChained }),
    });
    expect(slotFault([ship(600, true)], night)).toBeNull();
    expect(slotFault([ship(600, false)], night)).toMatch(/after bedtime/);
    // With `startChain` absent, only a launch at T+0 is in the chain.
    expect(slotFault([ship(0)], night)).toBeNull();
    expect(slotFault([ship(600)], night)).toMatch(/after bedtime/);
    // A plan that starts at bedtime starts awake, and the pad delays its chain past bedtime.
    const bedtime = { ...night, wakeOffsetSeconds: W };
    expect(slotFault([ship(600, true)], bedtime)).toBeNull();
    expect(slotFault([ship(600, false)], bedtime)).toMatch(/after bedtime/);
  });

  it('agrees with the arena on random calendars across slots', () => {
    const rand = seededRandom(11);
    for (let trial = 0; trial < 400; trial++) {
      const sleepSeconds = [0, 8 * H, 12 * H][trial % 3];
      const wake = sleepSeconds > 0 && rand() < 0.5 ? Math.floor(rand() * D) : 0;
      const firstNight = sleepSeconds > 0 && wake > D - sleepSeconds ? D - wake : 0;
      const horizon = (1 + Math.floor(rand() * 3)) * D;
      const menu: { id: string; actualTime: number; nights: number; actualFuel: number; atStartSeconds?: number }[] =
        [];
      const slots: { option: number; optionId: string; launchAt: number }[][] = [[], [], []];
      // Each launch goes up as soon as the pad and its slot allow, a second before or after that, or at a random time,
      // so that many calendars fall exactly on the pad rule and on the start chain.
      let previous = 0;
      const free = [0, 0, 0];
      for (let i = 0; i < 1 + Math.floor(rand() * 7); i++) {
        const k = Math.floor(rand() * 3);
        const fuel = Math.round(rand() * 20 * M);
        const nights = sleepSeconds > 0 && rand() < 0.3 ? 1 : 0;
        const wakingSeconds = Math.round(rand() * 10 * H);
        const atStart = firstNight > 0 && rand() < 0.3 ? Math.round(rand() * 20 * H) : undefined;
        const pick = rand();
        const earliest = Math.max(previous + fuel / RATE, free[k]);
        const launchAt =
          pick < 0.5 ? earliest : pick < 0.6 ? earliest - 1 : pick < 0.7 ? earliest + 1 : Math.round(rand() * 2 * D);
        menu.push({
          id: `o${i}`,
          actualTime: wakingSeconds,
          nights,
          actualFuel: fuel,
          ...(atStart && { atStartSeconds: atStart }),
        });
        slots[k].push({ option: i, optionId: `o${i}`, launchAt });
        slots[k].sort((a, b) => a.launchAt - b.launchAt);
        previous = Math.max(previous, launchAt);
        free[k] = launchAt + (atStart ?? wakingSeconds + nights * sleepSeconds);
      }
      const sleep = { sleepSeconds, horizonSeconds: horizon, ...(wake > 0 && { wakeOffsetSeconds: wake }) };
      const pads = slots.map(slot =>
        slot.map(l => ({ launchAt: l.launchAt, padSeconds: menu[l.option].actualFuel / RATE }))
      );
      const chained = startChain(pads);
      const planner =
        padFault(pads) ??
        slots
          .map((slot, k) =>
            slotFault(
              slot.map((l, i) => ({
                launchAt: l.launchAt,
                wakingSeconds: menu[l.option].actualTime,
                nights: menu[l.option].nights,
                ...(menu[l.option].atStartSeconds !== undefined && { atStartSeconds: menu[l.option].atStartSeconds }),
                startChain: chained[k][i],
              })),
              sleep
            )
          )
          .find(f => f !== null) ??
        null;
      const arena = calendarFaults(
        slots,
        menu,
        menu.map(() => 1),
        { ...sleep, slots: 3, fuelingRate: RATE }
      );
      expect(planner === null, `${planner} / ${arena.join('; ')}`).toBe(arena.length === 0);
    }
  });
});

describe('the solver with the fueling pad', () => {
  // Ten-hour ships, each fueled for ten minutes. The more of them fly, the better the plan.
  const tenHours = () => [makeOpt(600, 10 * H, [['B', 1]])];

  it('spaces launches that would go up together, and plans only what then fits', () => {
    // Without the pad each slot fits exactly three launches in 30 hours. The first fueling already delays every slot,
    // so with the pad none fits three.
    const problem = problemOf(tenHours(), 30 * H);
    const result = reportOn(problem);
    const order = padOrder(problem, result.calendar!);
    expect(order.length).toBe(6);
    expect(order[0].at).toBeGreaterThanOrEqual(600);
    for (let i = 1; i < order.length; i++) expect(order[i].at - order[i - 1].at).toBeGreaterThanOrEqual(600 - 1e-6);
    // The MILP itself planned six, so the layout had nothing to trim.
    expect(result.layoutStats!.launchesTrimmed).toBe(0);
    expect(arenaFaults(problem, result)).toEqual([]);
  });

  it('doubles only the launches that are fueled before the 2x window closes', () => {
    // The one-hour window is shorter than the flight, so only each slot's first launch can be doubled, as its overhang.
    // At 25 minutes of fueling each, two of the three go up before the window closes.
    const options = [...capacityVariants([makeOpt(1500, 10 * H, [['B', 1]])], H)];
    const problem = problemOf(options, 30 * H, { eventWindowSeconds: H });
    const result = reportOn(problem);
    const doubled = result.calendar!.flat().filter(l => l.doubled);
    expect(doubled.length).toBe(2);
    for (const l of doubled) expect(l.launchAt).toBeLessThanOrEqual(H);
    expect(arenaFaults(problem, result)).toEqual([]);
    // At ten minutes each, all three do.
    const quick = problemOf([...capacityVariants(tenHours(), H)], 30 * H, { eventWindowSeconds: H });
    const fast = reportOn(quick);
    expect(fast.calendar!.flat().filter(l => l.doubled && l.launchAt <= H).length).toBe(3);
    expect(arenaFaults(quick, fast)).toEqual([]);
  });

  it('sends one launch a slot back to back from T+0 when the plan starts in the night, then waits for the wake-up', () => {
    // Twenty hours after waking, four hours of the night are left.
    const wake = 20 * H;
    const problem = sleepProblemOf([makeOpt(600, 2 * H, [['B', 1]])], 2 * D, wake);
    const result = reportOn(problem);
    const order = padOrder(problem, result.calendar!);
    const firstWake = D - wake;
    const night = order.filter(l => l.at < firstWake);
    expect(night.length).toBe(3);
    let fueled = 0;
    for (const l of night) {
      fueled += l.pad;
      expect(l.at).toBeCloseTo(fueled, 6);
    }
    expect(arenaFaults(problem, result)).toEqual([]);
  });

  it('fuels the first ship of a day overnight and spaces the rest from the wake-up', () => {
    const problem = sleepProblemOf([makeOpt(600, 4 * H, [['B', 1]])], 2 * D, 0);
    const result = reportOn(problem);
    const morning = padOrder(problem, result.calendar!).filter(l => l.at >= D && l.at < D + H);
    expect(morning.length).toBeGreaterThan(1);
    expect(morning[0].at).toBe(D);
    for (let i = 1; i < morning.length; i++)
      expect(morning[i].at - morning[i - 1].at).toBeGreaterThanOrEqual(600 - 1e-6);
    expect(arenaFaults(problem, result)).toEqual([]);
  });

  it('launches the start chain past bedtime when the plan starts at bedtime', () => {
    const problem = sleepProblemOf([makeOpt(600, 4 * H, [['B', 1]])], 2 * D, W);
    const result = reportOn(problem);
    const first = padOrder(problem, result.calendar!).filter(l => l.at < S);
    expect(first.length).toBeGreaterThan(0);
    expect(first[0].at).toBeCloseTo(600, 6);
    expect(arenaFaults(problem, result)).toEqual([]);
  });

  it('makes calendars the arena accepts with every mix of sleep, wake offset and 2x window', () => {
    const options = [
      makeOpt(900, 10 * H, [['B', 1]]),
      makeOpt(120, 2 * H, [['B', 0.3]]),
      makeOpt(1800, 20 * H, [['B', 2]]),
    ];
    const problems = [
      problemOf(options, 3 * D),
      problemOf([...capacityVariants(options, 30 * H)], 3 * D, { eventWindowSeconds: 30 * H }),
      sleepProblemOf(options, 3 * D, 0),
      sleepProblemOf(options, 3 * D, 0, { eventWindowSeconds: 30 * H }),
      sleepProblemOf(options, 3 * D, 12 * H, { eventWindowSeconds: 30 * H }),
      sleepProblemOf(options, 3 * D, 20 * H, { eventWindowSeconds: 30 * H }),
    ];
    for (const problem of problems) {
      const result = reportOn(problem);
      expect(result.calendar!.flat().length).toBeGreaterThan(0);
      expect(arenaFaults(problem, result)).toEqual([]);
    }
  });
});

describe('a problem without the fueling pad', () => {
  const options = [makeOpt(900, 10 * H, [['B', 1]]), makeOpt(120, 2 * H, [['B', 0.3]])];

  it('has no pad row, level or column in its MILP', () => {
    for (const problem of [
      problemOf(options, 3 * D, { fuelingRate: undefined }),
      sleepProblemOf(options, 3 * D, 0, { fuelingRate: undefined, eventWindowSeconds: 30 * H }),
    ]) {
      const { model, layout, milp } = matricesOf(problem, [1, 0.1]);
      expect(model.fuelingRate).toBe(0);
      expect(model.groups.every(g => g.padSeconds === 0)).toBe(true);
      expect(layout.padLevels).toEqual([]);
      expect(milp.columnCount).toBe(layout.padBase);
      expect(milp.rowNames.some(name => name.startsWith('pad'))).toBe(false);
    }
  });

  it('sends a launch from every slot at T+0, with no layout statistics', () => {
    const result = solveWith(problemOf(options, 3 * D, { fuelingRate: undefined }), solve);
    expect(result.layoutStats).toBeUndefined();
    expect(result.calendar!.map(slot => slot[0]?.launchAt)).toEqual([0, 0, 0]);
  });

  it('gives a solution without a `fuelingRate`; one with the pad carries the rate', async () => {
    const args = craftArgs(options, { fuelCapacity: 1e9, timeCapacityPerSlot: 3 * D });
    expect((await optimizeFull(args)).fuelingRate).toBeUndefined();
    const padded = await optimizeFull({ ...args, fuelingRate: 2 });
    expect(padded.fuelingRate).toBe(2);
    const first = padded.slots!.flatMap(slot => slot.launches.slice(0, 1).map(l => l.launchAt)).sort((a, b) => a - b);
    expect(first[0]).toBeGreaterThan(0);
  });
});
