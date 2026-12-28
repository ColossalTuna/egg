// The app's sleep model (`lib/mission-optimizer/sleep.ts`) and the plans `optimizeFull` makes with it. The arena has
// its own copy of the variant rules, so the tests here compare the two copies.

import { describe, it, expect } from 'vitest';

import { ei, MissionType } from 'lib';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { computeMissionLegendaryRows } from 'lib/mission-optimizer/optimizer-views';
import {
  MAX_SLEEP_SECONDS,
  sleepCapacity,
  sleepSecondsOf,
  sleepVariants,
  startVariants,
  wakeOffsetSecondsOf,
} from 'lib/mission-optimizer/sleep';
import { MAX_SLEEP_HOURS } from 'lib/mission-optimizer/schedule-settings';
import type { LaunchSolution } from 'lib/mission-optimizer/types';
import { isMissionFilters, newMissionFilters, type MissionFilters } from '@/store/schema';
import {
  sleepCapacity as arenaSleepCapacity,
  sleepVariants as arenaSleepVariants,
  startVariants as arenaStartVariants,
  wakeOffsetOf as arenaWakeOffsetOf,
} from '../arena/sleep';
import { craftArgs, HOUR, isOvernight, makeChoice, makeOpt, makeSolution, shipsLaunched, SLEEP } from './spec-helpers';

const DAY = 24 * HOUR;

// Launches from 0 seconds to four days, for comparing the app with the arena. The last two match a waking window and a
// day exactly.
const LAUNCHES: { id: string; actualTime: number }[] = [];
for (let seconds = 0; seconds <= 4 * DAY; seconds += 1234) LAUNCHES.push({ id: `d${seconds}`, actualTime: seconds });
LAUNCHES.push({ id: 'w', actualTime: 16 * HOUR }, { id: 'day', actualTime: DAY });

// The variants of one ship under 8 hours of sleep, as [id, hours charged, nights].
const variantsOf = (hours: number) => {
  const option: { id: string; actualTime: number; nights?: number } = { id: 'x', actualTime: hours * HOUR };
  return sleepVariants([option], SLEEP).map(v => [v.id, v.actualTime / HOUR, v.nights]);
};

describe('sleepVariants', () => {
  it('gives a short ship a daytime variant and a zero-second launch at bedtime', () => {
    expect(variantsOf(1 / 3)).toEqual([
      ['x', 1 / 3, 0],
      ['x~night1', 0, 1],
    ]);
  });

  it('charges an overnight launch only the waking hours it takes', () => {
    const [day, night] = variantsOf(9.6);
    expect(day).toEqual(['x', 9.6, 0]);
    expect(night[0]).toBe('x~night1');
    expect(night[1]).toBeCloseTo(1.6, 9);
    expect(night[2]).toBe(1);
  });

  it('has no daytime variant for a ship longer than the waking window', () => {
    const variants = variantsOf(19.2);
    expect(variants).toHaveLength(1);
    expect(variants[0][1]).toBeCloseTo(11.2, 9);
    expect(variants[0][2]).toBe(1);
  });

  it('offers every number of nights a long ship can span', () => {
    const [one, two] = variantsOf(28.8);
    expect(one[1]).toBeCloseTo(20.8, 9);
    expect(one[2]).toBe(1);
    // Between two nights lies one whole waking window, so two nights cost at least that.
    expect(two).toEqual(['x~night2', 16, 2]);

    const extended = variantsOf(38.4);
    expect(extended.map(v => v[2])).toEqual([1, 2]);
    expect(extended[0][1]).toBeCloseTo(30.4, 9);
    expect(extended[1][1]).toBeCloseTo(22.4, 9);
  });

  it('splits the duration after the effort floor, so the floor applies to overnight launches too', () => {
    // At Low effort a 20-minute ship is charged a day. Over one night or two it has to cost a whole waking window, or
    // sleep would make Low effort cheaper.
    expect(variantsOf(24)).toEqual([
      ['x~night1', 16, 1],
      ['x~night2', 16, 2],
    ]);
  });

  it('keeps the other fields of the option', () => {
    const option = { id: 'a', actualTime: HOUR, rawTime: 600, cost: 7 };
    for (const variant of sleepVariants([option], SLEEP)) {
      expect(variant.rawTime).toBe(600);
      expect(variant.cost).toBe(7);
    }
    expect(option).toEqual({ id: 'a', actualTime: HOUR, rawTime: 600, cost: 7 });
  });

  it('returns the menu itself with no sleep', () => {
    // A `~night<m>` variant here would be charged a night that does not exist.
    const menu = [
      { id: 'a', actualTime: HOUR },
      { id: 'b', actualTime: 2 * DAY },
    ];
    expect(sleepVariants(menu, 0)).toBe(menu);
    expect(sleepVariants(menu, -1)).toBe(menu);
    expect(sleepVariants(menu, NaN)).toBe(menu);
    expect(menu).toEqual([
      { id: 'a', actualTime: HOUR },
      { id: 'b', actualTime: 2 * DAY },
    ]);
  });

  it('agrees with the arena on every duration and sleep window', () => {
    for (const hours of [0, 0.5, 4, 6, 8, 10, 12, MAX_SLEEP_HOURS]) {
      expect(sleepVariants(LAUNCHES, hours * HOUR)).toEqual(arenaSleepVariants(LAUNCHES, hours * HOUR));
    }
  });
});

describe('startVariants', () => {
  // The plan starts 20 hours after waking, so four hours of the 8-hour night are left. As [id, waking hours charged,
  // nights, hours until landing].
  const at = (hours: number, horizon = 3 * DAY) =>
    startVariants([{ id: 'x', actualTime: hours * HOUR }], SLEEP, 20 * HOUR, horizon).map(v => [
      v.id,
      v.actualTime / HOUR,
      v.nights,
      v.atStartSeconds! / HOUR,
    ]);

  it('charges nothing for a ship back before the first wake-up, and holds the slot until it lands', () => {
    expect(at(1)).toEqual([['x~start', 0, 0, 1]]);
    expect(at(4)).toEqual([['x~start', 0, 0, 4]]);
  });

  it('charges the waking hours a ship is still out for after the first wake-up', () => {
    expect(at(10)).toEqual([['x~start', 6, 0, 10]]);
    // It lands at bedtime, so it is charged the whole first day.
    expect(at(20)).toEqual([['x~start', 16, 0, 20]]);
  });

  it('charges the night a ship lands in, unless the horizon ends before it does', () => {
    expect(at(24)).toEqual([['x~start', 16, 1, 24]]);
    expect(at(30)).toEqual([['x~start', 18, 1, 30]]);
    // A one-day horizon ends inside that night, so the budget does not contain it.
    expect(at(24, DAY)).toEqual([['x~start', 16, 0, 24]]);
    expect(at(25, DAY)).toEqual([]);
  });

  it('returns no variants unless the plan starts in the night', () => {
    for (const wake of [0, 4 * HOUR, 16 * HOUR]) {
      expect(startVariants([{ id: 'x', actualTime: HOUR }], SLEEP, wake, DAY)).toEqual([]);
    }
    expect(startVariants([{ id: 'x', actualTime: HOUR }], 0, 20 * HOUR, DAY)).toEqual([]);
  });

  it('agrees with the arena on every charge, offset, horizon and sleep window', () => {
    for (const sleep of [4 * HOUR, SLEEP, 12 * HOUR, MAX_SLEEP_HOURS * HOUR]) {
      for (const hours of [0, 12, 16, 17, 20, 23, 23.9]) {
        for (const horizon of [HOUR, 5 * HOUR, DAY, 2.5 * DAY, 4 * DAY]) {
          expect(startVariants(LAUNCHES, sleep, hours * HOUR, horizon)).toEqual(
            arenaStartVariants(LAUNCHES, sleep, hours * HOUR, horizon)
          );
        }
      }
    }
  });
});

describe('sleepCapacity', () => {
  it('counts whole days as a waking window and a night each', () => {
    expect(sleepCapacity(3 * DAY, SLEEP)).toEqual({ wakingSecondsPerSlot: 48 * HOUR, nightsPerSlot: 3 });
  });

  it('gives a trailing partial day its waking hours and no night', () => {
    expect(sleepCapacity(2.5 * DAY, SLEEP)).toEqual({ wakingSecondsPerSlot: 44 * HOUR, nightsPerSlot: 2 });
    // The last day ends after bedtime, so all of its waking hours count.
    expect(sleepCapacity(2 * DAY + 20 * HOUR, SLEEP)).toEqual({
      wakingSecondsPerSlot: 48 * HOUR,
      nightsPerSlot: 2,
    });
  });

  it('agrees with the arena on every horizon', () => {
    for (const horizon of [0, 1, HOUR, 15 * HOUR, DAY, DAY + 1, 2.5 * DAY, 30 * DAY, NaN, -5, Infinity]) {
      for (const hours of [4, 8, 12, MAX_SLEEP_HOURS]) {
        expect(sleepCapacity(horizon, hours * HOUR)).toEqual(arenaSleepCapacity(horizon, hours * HOUR));
      }
    }
  });

  it('agrees with the arena on every horizon, wake offset and sleep window', () => {
    for (const horizon of [0, 1, HOUR, 15 * HOUR, DAY, DAY + 1, 2.5 * DAY, 30 * DAY, NaN, -5]) {
      for (const sleep of [4 * HOUR, SLEEP, 12 * HOUR, 16 * HOUR]) {
        for (const hours of [0, 0.5, 4, 8, 12, 16, 17, 20, 23, 23.9]) {
          const wake = wakeOffsetSecondsOf(hours * HOUR, sleep);
          expect(sleepCapacity(horizon, sleep, wake)).toEqual(arenaSleepCapacity(horizon, sleep, wake));
        }
      }
    }
  });
});

describe('the sleep setting', () => {
  it('reads the wake offset as 0 without sleep or from a day up, and like the arena otherwise', () => {
    for (const value of [undefined, 0, -1, NaN, Infinity, DAY, 30 * HOUR]) {
      expect(wakeOffsetSecondsOf(value, SLEEP)).toBe(0);
    }
    expect(wakeOffsetSecondsOf(5 * HOUR, 0)).toBe(0);
    for (const sleep of [4 * HOUR, SLEEP, 12 * HOUR]) {
      for (const hours of [0, 1, 5.5, 12, 16, 19, 23]) {
        expect(wakeOffsetSecondsOf(hours * HOUR, sleep)).toBe(arenaWakeOffsetOf(hours * HOUR, sleep));
      }
    }
  });

  it('reads an unusable sleep window as none', () => {
    for (const value of [undefined, 0, -1, NaN, Infinity]) expect(sleepSecondsOf(value)).toBe(0);
    expect(sleepSecondsOf(SLEEP)).toBe(SLEEP);
    expect(sleepSecondsOf(23 * HOUR)).toBe(MAX_SLEEP_SECONDS);
  });

  it('defaults to no sleep', () => {
    expect(newMissionFilters().sleepHours).toBe(0);
  });

  it('accepts stored filters without sleepHours, and rejects a mistyped one', () => {
    const stored: Partial<MissionFilters> = newMissionFilters();
    delete stored.sleepHours;
    expect(isMissionFilters(stored)).toBe(true);
    expect(isMissionFilters({ ...stored, sleepHours: 8 })).toBe(true);
    expect(isMissionFilters({ ...stored, sleepHours: '8' })).toBe(false);
  });

  it('accepts stored filters without sleepEnabled, and rejects a mistyped one', () => {
    const stored: Partial<MissionFilters> = newMissionFilters();
    delete stored.sleepEnabled;
    expect(isMissionFilters({ ...stored, sleepHours: 8 })).toBe(true);
    expect(isMissionFilters({ ...stored, sleepEnabled: 'on' })).toBe(false);
    expect(newMissionFilters().sleepEnabled).toBe(false);
  });

  it('accepts stored filters without hoursSinceWake, and rejects a mistyped one', () => {
    const stored: Partial<MissionFilters> = newMissionFilters();
    delete stored.hoursSinceWake;
    expect(isMissionFilters(stored)).toBe(true);
    expect(isMissionFilters({ ...stored, hoursSinceWake: 3.5 })).toBe(true);
    expect(isMissionFilters({ ...stored, hoursSinceWake: '3.5' })).toBe(false);
    expect(newMissionFilters().hoursSinceWake).toBe(0);
  });
});

describe('optimizeFull with a sleep window', () => {
  // One-hour ships that bring an ingredient of the target. Only time limits the plan, so it flies as many as fit.
  const args = (horizon: number) =>
    craftArgs([makeOpt(1, HOUR, [['B', 1]])], { fuelCapacity: 1e9, timeCapacityPerSlot: horizon });
  const daytime = (choice: LaunchSolution) => !isOvernight(choice);

  it('plans around the clock when the sleep window is absent or zero', async () => {
    const around = await optimizeFull(args(3 * DAY));
    expect(around.sleepSeconds).toBeUndefined();
    expect(around.choiceHistory.every(c => !('nights' in c))).toBe(true);
    expect(shipsLaunched(around, daytime)).toBe(3 * 72);
    expect(await optimizeFull({ ...args(3 * DAY), sleepSeconds: 0 })).toEqual(around);
  });

  it('fills each waking window and flies one ship through each night', async () => {
    const around = await optimizeFull(args(3 * DAY));
    const plan = await optimizeFull({ ...args(3 * DAY), sleepSeconds: SLEEP });

    expect(plan.sleepSeconds).toBe(SLEEP);
    // Sixteen one-hour launches fit a 16-hour day exactly, in each of three slots on each of three days.
    expect(shipsLaunched(plan, daytime)).toBe(3 * 3 * 16);
    // One bedtime launch per slot per night, which takes no waking time.
    expect(shipsLaunched(plan, isOvernight)).toBe(3 * 3);
    const bedtime = plan.choiceHistory.find(isOvernight)!;
    expect(bedtime.nights).toBe(1);
    expect(bedtime.actualTime).toBe(0);

    // The last ship of each slot is collected when the player wakes on the last morning, which is the horizon.
    expect(plan.slots).toHaveLength(3);
    for (const slot of plan.slots!) {
      expect(slot.launches).toHaveLength(3 * 17);
      expect(slot.loadSeconds).toBe(3 * DAY);
      expect(slot.rawLoadSeconds).toBe(3 * 17 * HOUR);
    }
    expect(plan.timeUnitsUsed).toBe(3 * DAY);
    expect(plan.runningTimeSeconds).toBe(3 * 17 * HOUR);

    // Sleep costs launches.
    expect(plan.bestProbability).toBeGreaterThan(0);
    expect(plan.bestProbability).toBeLessThan(around.bestProbability);
  });

  it('plans a trailing partial day without a night after it', async () => {
    const plan = await optimizeFull({ ...args(2.5 * DAY), sleepSeconds: SLEEP });
    // Two whole days and twelve waking hours of a third: 44 daytime launches and two nights per slot.
    expect(shipsLaunched(plan, daytime)).toBe(3 * 44);
    expect(shipsLaunched(plan, isOvernight)).toBe(3 * 2);
    expect(plan.timeUnitsUsed).toBe(2.5 * DAY);
  });

  it('returns an empty plan when no launch fits the horizon', async () => {
    const plan = await optimizeFull({ ...args(0.5 * HOUR), sleepSeconds: SLEEP });
    expect(plan.choiceHistory).toHaveLength(0);
    expect(plan.timeUnitsUsed).toBe(0);
    expect(plan.slots).toBeUndefined();
  });
});

describe('legendary sources of a sleep-aware plan', () => {
  it('lists a mission flown by day and overnight as one source', () => {
    const ship = new MissionType(ei.MissionInfo.Spaceship.HENERPRISE, ei.MissionInfo.DurationType.SHORT);
    const choice = (numShipsLaunched: number, nights: number) =>
      makeChoice({ ship, nights, numShipsLaunched, legendarySupplyVector: new Map([['A', 0.01]]) });
    const rows = computeMissionLegendaryRows(makeSolution({ choiceHistory: [choice(30, 0), choice(10, 1)] }), 'A');
    expect(rows).toHaveLength(1);
    expect(rows[0].numShipsLaunched).toBe(40);
    expect(rows[0].legendaryDrops).toBeCloseTo(0.4, 12);
  });
});
