// Plans that start some time after the player woke up (`lib/mission-optimizer/solver/SPEC.md` section 17). The solver
// works on the player's regular day, which starts the wake offset before the plan does. The arena implements the rule
// separately (`tests/arena/sleep.ts` and `calendar.ts`), and the verifier is checked against that copy.

import { describe, expect, it } from 'vitest';

import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { sinceWake } from 'lib/mission-optimizer/optimizer-views';
import { sleepCapacity, sleepVariants } from 'lib/mission-optimizer/sleep';
import {
  daySchedule,
  fitCoefficient,
  lastWakingInstant,
  leastWakingIn,
  wakingSecondsBefore,
  windowShape,
} from 'lib/mission-optimizer/solver/days';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { DAY_SECONDS as D, normalizeProblem, type PlanProblem } from 'lib/mission-optimizer/solver/types';
import { slotFault } from 'lib/mission-optimizer/solver/verify';
import type { LaunchOption } from 'lib/mission-optimizer/types';
import { calendarFaults } from '../arena/calendar';
import {
  HOUR as H,
  SLEEP as S,
  WAKING as W,
  craftArgs,
  isOvernight,
  makeOpt,
  makeSolution,
  matricesOf,
  seededRandom,
  shipsLaunched,
  sleepProblem,
} from './spec-helpers';

const solve = await loadHighs();

// A launch time as seconds since the player's last wake-up, and whether they are awake then.
const timeOfDay = (launchAt: number, wake: number) => (((launchAt + wake) % D) + D) % D;
const awake = (launchAt: number, wake: number) => timeOfDay(launchAt, wake) <= W + 1e-6;

const problemOf = (options: LaunchOption[], horizon: number, wake: number, over: Partial<PlanProblem> = {}) =>
  sleepProblem(sleepVariants(options, S), horizon, { fuelCapacity: 1e9, ...over }, wake);

describe('normalizing the wake offset', () => {
  const base = problemOf([makeOpt(1, H, [['B', 1]])], 3 * D, 0);

  it('leaves it out when it is absent or 0', () => {
    expect(normalizeProblem(base).sleep).toEqual({ sleepSeconds: S, horizonSeconds: 3 * D });
    const zero = normalizeProblem({ ...base, sleep: { ...base.sleep!, wakeOffsetSeconds: 0 } });
    expect(zero.sleep).toEqual({ sleepSeconds: S, horizonSeconds: 3 * D });
    expect('wakeOffsetSeconds' in zero.sleep!).toBe(false);
  });

  it('keeps any offset under a day, the night included', () => {
    const at = (wakeOffsetSeconds: number) =>
      normalizeProblem({ ...base, sleep: { ...base.sleep!, wakeOffsetSeconds } }).sleep!.wakeOffsetSeconds;
    expect(at(5 * H)).toBe(5 * H);
    expect(at(W)).toBe(W);
    expect(at(20 * H)).toBe(20 * H);
  });

  it('throws on an offset that is not a time of day', () => {
    for (const wakeOffsetSeconds of [-1, NaN, Infinity, D]) {
      expect(() => normalizeProblem({ ...base, sleep: { ...base.sleep!, wakeOffsetSeconds } })).toThrow(/wake offset/);
    }
  });
});

describe('a slot that starts after wake-up', () => {
  it('is scheduled on the regular day from that wake-up, up to the plan’s horizon', () => {
    const capacity = sleepCapacity(3 * D, S, 12 * H);
    const day = daySchedule(
      { sleepSeconds: S, horizonSeconds: 3 * D, wakeOffsetSeconds: 12 * H },
      capacity.wakingSecondsPerSlot,
      capacity.nightsPerSlot
    );
    expect(day).toMatchObject({ horizonSeconds: 3 * D + 12 * H, planHorizonSeconds: 3 * D, nights: 3, windows: 4 });
    // The fourth morning, up to the horizon 12 hours in.
    expect(day.tailSeconds).toBe(12 * H);
    const plain = daySchedule({ sleepSeconds: S, horizonSeconds: 3 * D }, 48 * H, 3);
    expect(plain).toEqual({
      sleepSeconds: S,
      wakingSeconds: W,
      horizonSeconds: 3 * D,
      planHorizonSeconds: 3 * D,
      wakeOffsetSeconds: 0,
      firstNightSeconds: 0,
      nights: 3,
      windows: 3,
      tailSeconds: 0,
    });
  });

  it('reads the 2x window on the regular day, less the hours before the plan starts', () => {
    // Twelve hours after waking, a six-hour window closes in the night. Its last waking instant is bedtime, four hours
    // into the plan.
    expect(windowShape(6 * H, W, 12 * H)).toEqual({ latest: W, nights: 0, waking: 4 * H, partial: W });
    // An 18-hour window also has the next morning's first six hours.
    expect(windowShape(18 * H, W, 12 * H)).toEqual({ latest: D + 6 * H, nights: 1, waking: 10 * H, partial: 6 * H });
    expect(windowShape(18 * H, W, 0)).toEqual(windowShape(18 * H, W));
  });

  it('charges a doubled launch the fewest waking seconds over every start the plan and the window allow', () => {
    // Checks `leastWakingIn` against brute force over starts on a one-minute grid.
    for (const wake of [0, 3 * H, 12 * H, W]) {
      for (const block of [0, 30 * 60, 5 * H, 10 * H, 20 * H, 40 * H]) {
        for (const window of [H, 10 * H, 30 * H]) {
          const latest = lastWakingInstant(window + wake, W);
          let least = Infinity;
          for (let t = wake; t <= latest; t += 60) {
            if (t - Math.floor(t / D) * D > W) continue;
            least = Math.min(least, wakingSecondsBefore(t + block, W) - wakingSecondsBefore(t, W));
          }
          least = Math.min(least, wakingSecondsBefore(latest + block, W) - wakingSecondsBefore(latest, W));
          expect(leastWakingIn(block, latest, W, wake)).toBeCloseTo(least, 6);
        }
      }
    }
  });

  it('reserves the hours before the plan starts in every fit row, and nothing at an offset of 0', () => {
    const options = [makeOpt(1, 5 * H, [['B', 1]]), makeOpt(1, 3 * H, [['B', 0.5]])];
    const rows = (wake: number) => {
      const { milp } = matricesOf(problemOf(options, 3 * D, wake), [1, 0.1]);
      return milp.rowNames.flatMap((name, r) =>
        name.startsWith('fit_') ? [[name, milp.rowUpper[r], Number(name.split('_q')[1])] as const] : []
      );
    };
    const plain = rows(0);
    expect(plain.length).toBeGreaterThan(0);
    for (const [, upper] of plain) expect(upper).toBe(3);
    const offset = rows(4 * H);
    expect(offset.map(([name]) => name)).toEqual(plain.map(([name]) => name));
    for (const [, upper, q] of offset) expect(upper).toBeCloseTo(4 - fitCoefficient(4 * H, 0, W, q), 12);
  });
});

describe('the verifier with a wake offset', () => {
  const sleep = { sleepSeconds: S, horizonSeconds: 2 * D, wakeOffsetSeconds: 12 * H };
  const at = (launchAt: number, wakingSeconds = H, nights = 0) => ({ launchAt, wakingSeconds, nights });

  it('accepts what is left of the first day and the next wake-up', () => {
    expect(slotFault([at(0), at(3 * H), at(12 * H), at(D)], sleep)).toBeNull();
    // A launch at bedtime, four hours in, that holds the slot until the next wake-up.
    expect(slotFault([at(4 * H, 0, 1), at(12 * H)], sleep)).toBeNull();
  });

  it('rejects a launch in the shifted night, and one before the plan starts', () => {
    expect(slotFault([at(5 * H)], sleep)).toMatch(/after bedtime/);
    expect(slotFault([at(11 * H)], sleep)).toMatch(/after bedtime/);
    expect(slotFault([at(5 * H)], { sleepSeconds: S, horizonSeconds: 2 * D })).toBeNull();
    expect(slotFault([at(-1)], sleep)).toMatch(/before the plan starts/);
    // The horizon counts from the plan's start.
    expect(slotFault([at(2 * D - H + 1)], sleep)).toMatch(/past the/);
  });

  it('agrees with the arena on random calendars', () => {
    const rand = seededRandom(7);
    for (let trial = 0; trial < 400; trial++) {
      const sleepSeconds = [4, 8, 12][trial % 3] * H;
      // The plan starts anywhere in the day. In the night, only T+0 may launch.
      const wake = Math.floor(rand() * D);
      const firstNight = wake > D - sleepSeconds ? D - wake : 0;
      const horizon = (1 + Math.floor(rand() * 4)) * D;
      let free = rand() < 0.1 ? -600 : 0;
      const launches: { launchAt: number; wakingSeconds: number; nights: number; atStartSeconds?: number }[] = [];
      for (let i = 0; i < 1 + Math.floor(rand() * 6); i++) {
        // The first launch is sometimes at T+0 and sometimes a minute after it. `atStartSeconds`, below, is drawn for
        // any launch, so the verifiers also see it where it is not allowed.
        const pick = rand();
        const launchAt = i === 0 && pick < 0.3 ? 0 : i === 0 && pick < 0.4 ? 60 : Math.round(free + rand() * 6 * H);
        const nights = rand() < 0.3 ? 1 + Math.floor(rand() * 2) : 0;
        const wakingSeconds = Math.round(rand() * 20 * H);
        const atStartSeconds = rand() < 0.4 ? Math.round(firstNight + rand() * 30 * H) : undefined;
        launches.push({ launchAt, wakingSeconds, nights, ...(atStartSeconds !== undefined && { atStartSeconds }) });
        free = launchAt + (atStartSeconds ?? wakingSeconds + nights * sleepSeconds) - (rand() < 0.1 ? 600 : 0);
      }
      const sleep = { sleepSeconds, horizonSeconds: horizon, wakeOffsetSeconds: wake };
      const planner = slotFault(launches, sleep);
      const menu = launches.map((l, i) => ({
        id: `o${i}`,
        actualTime: l.wakingSeconds,
        nights: l.nights,
        ...(l.atStartSeconds !== undefined && { atStartSeconds: l.atStartSeconds }),
      }));
      const calendar = [launches.map((l, i) => ({ option: i, optionId: `o${i}`, launchAt: l.launchAt }))];
      const arena = calendarFaults(
        calendar,
        menu,
        menu.map(() => 1),
        { ...sleep, slots: 1 }
      );
      expect(planner === null, `${planner} / ${arena.join('; ')}`).toBe(arena.length === 0);
    }
  });
});

describe('optimizeFull with a wake offset', () => {
  // One-hour launches, limited by nothing but time, so each plan flies as many as the days hold.
  const args = (horizon: number) =>
    craftArgs([makeOpt(1, H, [['B', 1]])], { fuelCapacity: 1e9, timeCapacityPerSlot: horizon, sleepSeconds: S });

  it('ignores an offset of 0, and any offset without sleep', async () => {
    const plain = await optimizeFull(args(3 * D));
    expect(plain.wakeOffsetSeconds).toBeUndefined();
    expect(await optimizeFull({ ...args(3 * D), wakeOffsetSeconds: 0 })).toEqual(plain);
    const around = await optimizeFull({ ...args(3 * D), sleepSeconds: undefined });
    expect(await optimizeFull({ ...args(3 * D), sleepSeconds: undefined, wakeOffsetSeconds: 5 * H })).toEqual(around);
  });

  it('fills the rest of the first day, every later day and the last morning', async () => {
    const wake = 4 * H;
    const plan = await optimizeFull({ ...args(3 * D), wakeOffsetSeconds: wake });
    expect(plan.wakeOffsetSeconds).toBe(wake);
    // 12 + 16 + 16 + 4 one-hour launches and three bedtime launches per slot.
    expect(shipsLaunched(plan, c => !isOvernight(c))).toBe(3 * 48);
    expect(shipsLaunched(plan, isOvernight)).toBe(3 * 3);
    for (const slot of plan.slots!) {
      expect(slot.launches[0].launchAt).toBe(0);
      for (const l of slot.launches) {
        expect(l.launchAt).toBeGreaterThanOrEqual(0);
        expect(awake(l.launchAt, wake)).toBe(true);
      }
      // Bedtimes are 12 hours in and every day after that.
      const nights = slot.launches.filter(l => (l.nights ?? 0) > 0).map(l => l.launchAt);
      expect(nights).toEqual([12 * H, 12 * H + D, 12 * H + 2 * D]);
      expect(slot.loadSeconds).toBe(3 * D);
    }
    expect(plan.timeUnitsUsed).toBe(3 * D);
  });

  it('sends an overnight launch first when the plan starts at bedtime, then waits for the wake-up', async () => {
    const plan = await optimizeFull({ ...args(3 * D), wakeOffsetSeconds: W });
    expect(shipsLaunched(plan, c => !isOvernight(c))).toBe(3 * 48);
    expect(shipsLaunched(plan, isOvernight)).toBe(3 * 3);
    for (const slot of plan.slots!) {
      expect(slot.launches[0]).toMatchObject({ launchAt: 0, nights: 1 });
      expect(slot.launches[1].launchAt).toBe(S);
      for (const l of slot.launches) expect(awake(l.launchAt, W)).toBe(true);
    }
  });

  it('doubles exactly the launches inside a 2x window, while the player is awake', async () => {
    // Bedtime comes four hours in, so a six-hour window holds four one-hour launches and the bedtime one.
    const wake = 12 * H;
    const plan = await optimizeFull({ ...args(3 * D), wakeOffsetSeconds: wake, eventWindowSeconds: 6 * H });
    expect(plan.eventWindowSeconds).toBe(6 * H);
    for (const slot of plan.slots!) {
      for (const l of slot.launches) {
        const doubled = (plan.choiceHistory[l.choice].variant ?? 'normal') !== 'normal';
        expect(awake(l.launchAt, wake)).toBe(true);
        expect(doubled).toBe(l.launchAt <= 6 * H);
      }
      expect(slot.launches.filter(l => l.launchAt <= 6 * H)).toHaveLength(5);
    }
  });
});

describe('optimizeFull with the plan starting in the night', () => {
  // Twenty hours after waking, four hours of the night are left: the first wake-up is at hour 4 and bedtime at hour 20.
  const wake = 20 * H;
  const args = (horizon: number, hours = 1) =>
    craftArgs([makeOpt(1, hours * H, [['B', 1]])], {
      fuelCapacity: 1e9,
      timeCapacityPerSlot: horizon,
      sleepSeconds: S,
      wakeOffsetSeconds: wake,
    });

  it('launches once a slot at T+0 and nothing more until the wake-up, then fills the days from it', async () => {
    const plan = await optimizeFull(args(3 * D));
    expect(plan.wakeOffsetSeconds).toBe(wake);
    for (const slot of plan.slots!) {
      const [first, second] = slot.launches;
      expect(first.launchAt).toBe(0);
      expect(plan.choiceHistory[first.choice].atStartSeconds).toBe(H);
      // It lands an hour later, with the player asleep, and still counts as flying through that night.
      expect(first.nights).toBe(1);
      expect(second.launchAt).toBe(4 * H);
      for (const l of slot.launches.slice(1)) expect(awake(l.launchAt, wake)).toBe(true);
      // The T+0 launch, 16 + 16 + 16 waking hours after the wake-up, and a bedtime launch on each of two whole nights.
      expect(slot.launches).toHaveLength(1 + 48 + 2);
    }
  });

  it('launches again as soon as a ship sent at T+0 lands after the wake-up', async () => {
    // The 10-hour ship lands 6 hours after the wake-up, with 10 of that day's waking hours left.
    const plan = await optimizeFull(args(3 * D, 10));
    for (const slot of plan.slots!) {
      expect(slot.launches[0].launchAt).toBe(0);
      expect(slot.launches[1].launchAt).toBe(10 * H);
    }
  });

  it('doubles only the T+0 launches when the 2x window closes before the wake-up', async () => {
    const plan = await optimizeFull({ ...args(3 * D), eventWindowSeconds: 2 * H });
    for (const slot of plan.slots!) {
      slot.launches.forEach((l, i) => {
        expect((plan.choiceHistory[l.choice].variant ?? 'normal') !== 'normal').toBe(i === 0);
      });
    }
  });
});

describe('the solver with a wake offset', () => {
  it('launches from the plan’s start on, and only while the player is awake', () => {
    // Four waking hours are left on the first day. A 10-hour ship sent then lands in the night.
    const options = [makeOpt(1, 10 * H, [['B', 1]]), makeOpt(1, 2 * H, [['B', 0.3]])];
    const wake = 12 * H;
    const problem = problemOf(options, 2 * D, wake);
    const result = solveWith(problem, solve);
    expect(result.calendar!.flat().length).toBeGreaterThan(0);
    for (const slot of result.calendar!) {
      for (const l of slot) {
        expect(l.launchAt).toBeGreaterThanOrEqual(0);
        expect(awake(l.launchAt, wake)).toBe(true);
      }
    }
    expect(result.calendar!.some(slot => slot[0]?.launchAt === 0)).toBe(true);
  });

  it('builds the same matrices and plan for an offset of 0 as for none', () => {
    const options = [makeOpt(1, 10 * H, [['B', 1]]), makeOpt(1, 2 * H, [['B', 0.3]]), makeOpt(1, 20 * H, [['B', 2]])];
    const plain = problemOf(options, 4 * D, 0, { eventWindowSeconds: 30 * H });
    const zero = { ...plain, sleep: { ...plain.sleep!, wakeOffsetSeconds: 0 } };
    const grid = [1, 0.5, 0.1, 0.01];
    expect(matricesOf(zero, grid)).toEqual(matricesOf(plain, grid));
    expect(solveWith(zero, solve, undefined, { report: true })).toEqual(
      solveWith(plain, solve, undefined, { report: true })
    );
  });
});

describe('the timeline with a wake offset', () => {
  it('counts days from the player’s wake-ups', () => {
    const solution = makeSolution({ sleepSeconds: S, wakeOffsetSeconds: 12 * H });
    expect(Math.floor(sinceWake(solution, 11 * H) / D)).toBe(0);
    expect(Math.floor(sinceWake(solution, 12 * H) / D)).toBe(1);
    expect(sinceWake(makeSolution({ sleepSeconds: S }), 11 * H)).toBe(11 * H);
  });
});
