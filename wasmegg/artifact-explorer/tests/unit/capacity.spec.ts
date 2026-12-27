// The app's 2x capacity event (`lib/mission-optimizer/capacity.ts`) and the plans `optimizeFull` makes with it. The
// solver's rows for the event are in `event-window.spec.ts`. The arena has its own copy of the variant rule, which is
// compared with the app's here.

import { describe, expect, it } from 'vitest';
import { ei, newShipsConfig, shipMaxLevel, spaceshipList, type ShipsConfig } from 'lib';
import { buildRecipeDag } from '@/lib';
import { capacityVariants, eventWindowSecondsOf, MAX_DOUBLE_CAPACITY_SECONDS } from 'lib/mission-optimizer/capacity';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { sleepVariants } from 'lib/mission-optimizer/sleep';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import type { PlanProblem } from 'lib/mission-optimizer/solver/types';
import type { LaunchOption } from 'lib/mission-optimizer/types';
import { craftArgs, HOUR, makeOpt, shipsLaunched } from './spec-helpers';
import { capacityVariants as arenaCapacityVariants } from '../arena/capacity';

const DAY = 24 * HOUR;
const TARGET = 'tachyon-deflector-4';

const solve = await loadHighs();

// Henerprise alone, with no FTL research: Short 24h, Standard 48h, Extended 96h. The Extended mission is longer than a
// whole 48h event, so its only doubled variant is the overhang.
function henerpriseOnly(): ShipsConfig {
  const config = newShipsConfig();
  config.epicResearchFTLLevel = 0;
  config.epicResearchZerogLevel = 0;
  config.showNodata = true;
  for (const ship of spaceshipList) config.shipVisibility[ship] = false;
  const hen = ei.MissionInfo.Spaceship.HENERPRISE;
  config.shipVisibility[hen] = true;
  config.shipLevels[hen] = shipMaxLevel(hen);
  return config;
}

const DAG = buildRecipeDag([TARGET], 30, null, 0);
const MENU = enumerateLaunchOptions(henerpriseOnly(), DAG);

function problemOf(options: readonly LaunchOption[], eventWindowSeconds: number): PlanProblem {
  return {
    options,
    dag: DAG,
    targets: [TARGET],
    fuelCapacity: 1e18,
    timeCapacityPerSlot: 30 * DAY,
    slots: 3,
    ownedStock: new Map<string, number>(),
    eventWindowSeconds,
  };
}

describe('capacityVariants', () => {
  it('leaves the menu untouched without a window', () => {
    for (const window of [0, -1, NaN]) expect(capacityVariants(MENU, window)).toBe(MENU);
  });

  it('emits normal and overhang for every launch, and event only for one that fits the window', () => {
    const window = 48 * HOUR;
    const all = capacityVariants(MENU, window);
    const byVariant = (v: string) => all.filter(o => o.variant === v);
    expect(byVariant('normal').map(o => o.id)).toEqual(MENU.map(o => o.id));
    expect(byVariant('overhang')).toHaveLength(MENU.length);
    expect(byVariant('event')).toHaveLength(MENU.filter(o => o.actualTime <= window).length);
    expect(byVariant('event').length).toBeLessThan(MENU.length);
  });

  it('makes a doubled option the same launch with exactly twice the drops', () => {
    const all = capacityVariants(MENU, 48 * HOUR);
    const normal = all.find(o => o.variant === 'normal' && o.legendaryYieldVector.size > 0)!;
    const twins = all.filter(o => o.variant !== 'normal' && o.id.startsWith(`${normal.id}::`));
    expect(twins.map(o => o.variant).sort()).toEqual(
      normal.actualTime <= 48 * HOUR ? ['event', 'overhang'] : ['overhang']
    );
    for (const doubled of twins) {
      expect(doubled.actualFuel).toBe(normal.actualFuel);
      expect(doubled.fuelByEgg).toBe(normal.fuelByEgg);
      expect(doubled.actualTime).toBe(normal.actualTime);
      expect(doubled.rawTime).toBe(normal.rawTime);
      expect(doubled.cost).toBe(normal.cost);
      expect(doubled.ship).toBe(normal.ship);
      expect(doubled.targetAfxId).toBe(normal.targetAfxId);
      for (const [item, qty] of normal.yieldVector) expect(doubled.yieldVector.get(item)).toBe(qty * 2);
      for (const [item, qty] of normal.supplyVector) expect(doubled.supplyVector.get(item)).toBe(qty * 2);
      for (const [item, qty] of normal.legendaryYieldVector) {
        expect(doubled.legendaryYieldVector.get(item)).toBe(qty * 2);
      }
    }
  });

  it('keeps the nights and waking seconds of options already split by sleep', () => {
    const slept = sleepVariants([makeOpt(1, 30 * HOUR, [['B', 1]])], 8 * HOUR);
    const both = capacityVariants(slept, 48 * HOUR);
    expect(both.map(o => [o.id.replace(/^opt-\d+/, 'x'), o.actualTime, o.nights, o.variant])).toEqual(
      slept.flatMap(o => {
        const id = o.id.replace(/^opt-\d+/, 'x');
        return [
          [id, o.actualTime, o.nights, 'normal'],
          ...(o.actualTime <= 48 * HOUR ? [[`${id}::event`, o.actualTime, o.nights, 'event']] : []),
          [`${id}::overhang`, o.actualTime, o.nights, 'overhang'],
        ];
      })
    );
  });
});

describe('capacityVariants against the arena copy', () => {
  it('gives the same variants, entry for entry, at every window', () => {
    const shape = (o: LaunchOption) => ({
      id: o.id,
      variant: o.variant,
      actualTime: o.actualTime,
      nights: o.nights,
      yieldVector: o.yieldVector,
      supplyVector: o.supplyVector,
      legendaryYieldVector: o.legendaryYieldVector,
    });
    for (const window of [0, HOUR, 24 * HOUR, 48 * HOUR, 96 * HOUR, 30 * DAY]) {
      expect(arenaCapacityVariants(MENU, window).map(shape)).toEqual(capacityVariants(MENU, window).map(shape));
    }
  });
});

describe('eventWindowSecondsOf', () => {
  it('reads anything unusable as no window and caps the rest at 48 hours', () => {
    expect(MAX_DOUBLE_CAPACITY_SECONDS).toBe(48 * HOUR);
    // Infinity is unusable too: no numeric value means "unlimited".
    for (const bad of [undefined, 0, -1, NaN, Infinity, -Infinity]) expect(eventWindowSecondsOf(bad)).toBe(0);
    expect(eventWindowSecondsOf(HOUR)).toBe(HOUR);
    expect(eventWindowSecondsOf(72 * HOUR)).toBe(48 * HOUR);
  });
});

describe('planning a real fleet through a 2x capacity window', () => {
  it('doubles exactly one launch per slot when the window is shorter than any mission', async () => {
    // The shortest mission takes 24h, so only an overhang can be doubled, and each slot launches one at t = 0.
    const options = capacityVariants(MENU, HOUR);
    expect(options.some(o => o.variant === 'event')).toBe(false);
    const result = solveWith(problemOf(options, HOUR), solve);
    for (const slot of result.calendar!) {
      const doubled = slot.filter(l => l.doubled);
      expect(doubled.map(l => [options[l.option].variant, l.launchAt])).toEqual([['overhang', 0]]);
    }
  });

  it('flies a mission longer than the whole window as an overhang, at 2x yield', async () => {
    const window = 48 * HOUR;
    const extended = capacityVariants(MENU, window).filter(o => o.actualTime === 96 * HOUR);
    expect(extended.some(o => o.variant === 'event')).toBe(false);
    const result = solveWith(problemOf(extended, window), solve);
    const doubled = result.calendar!.flat().filter(l => l.doubled);
    expect(doubled.length).toBe(3);
    expect(doubled.every(l => extended[l.option].variant === 'overhang' && l.launchAt === 0)).toBe(true);
  });

  it('never launches a doubled mission past the window, and is never worse off for a longer one', async () => {
    let previous = -1;
    for (const window of [0, 24 * HOUR, 48 * HOUR, 30 * DAY]) {
      const options = capacityVariants(MENU, window);
      const result = solveWith(problemOf(options, window), solve, undefined, { report: true });
      for (const slot of result.calendar!) {
        for (const l of slot) if (l.doubled) expect(l.launchAt).toBeLessThanOrEqual(window);
        expect(slot.filter(l => options[l.option].variant === 'overhang').length).toBeLessThanOrEqual(1);
      }
      const joint = result.reported!.jointProbability;
      expect(joint).toBeGreaterThanOrEqual(previous);
      previous = joint;
    }
  }, 60_000);
});

describe('optimizeFull with an event window', () => {
  const args = () =>
    craftArgs([makeOpt(1, 10, [['B', 1]]), makeOpt(1, 40, [['B', 5]])], {
      fuelCapacity: 1e6,
      timeCapacityPerSlot: 100,
    });

  it('makes the variants itself, and says which launches are doubled', async () => {
    const sol = await optimizeFull({ ...args(), eventWindowSeconds: 20 });
    expect(sol.eventWindowSeconds).toBe(20);
    const variants = sol.choiceHistory.map(c => c.variant);
    expect(variants.every(v => v === 'normal' || v === 'event' || v === 'overhang')).toBe(true);
    // Doubling costs nothing, so every slot has at least one doubled launch.
    expect(shipsLaunched(sol, c => c.variant !== 'normal')).toBeGreaterThanOrEqual(3);
    expect(sol.slots?.every(s => s.loadSeconds <= 100)).toBe(true);
  });

  it('returns the same solution for no window and a zero window, without event fields', async () => {
    const plain = await optimizeFull(args());
    const zero = await optimizeFull({ ...args(), eventWindowSeconds: 0 });
    expect('eventWindowSeconds' in plain).toBe(false);
    expect(plain.choiceHistory.every(c => !('variant' in c))).toBe(true);
    expect(zero).toEqual(plain);
  });

  it('caps the window at 48 hours', async () => {
    const sol = await optimizeFull({ ...args(), eventWindowSeconds: 100 * HOUR });
    expect(sol.eventWindowSeconds).toBe(48 * HOUR);
  });

  it('plans a window together with a sleep window, doubling only what launches inside it', async () => {
    // Each slot's three-hour window holds one two-hour `event` launch, and the overhang.
    const sol = await optimizeFull({
      ...args(),
      options: [makeOpt(1, 2 * HOUR, [['B', 1]]), makeOpt(1, 6 * HOUR, [['B', 4]])],
      fuelCapacity: 30,
      timeCapacityPerSlot: 3 * DAY,
      sleepSeconds: 8 * HOUR,
      eventWindowSeconds: 3 * HOUR,
    });
    expect(sol.sleepSeconds).toBe(8 * HOUR);
    expect(sol.eventWindowSeconds).toBe(3 * HOUR);
    const events = shipsLaunched(sol, c => c.variant === 'event');
    const overhangs = shipsLaunched(sol, c => c.variant === 'overhang');
    expect(events + overhangs).toBeGreaterThan(0);
    expect(events).toBeLessThanOrEqual(3);
    expect(overhangs).toBeLessThanOrEqual(3);
    expect(shipsLaunched(sol, c => c.variant === 'normal')).toBeGreaterThan(0);
    expect(sol.choiceHistory.every(c => c.actualTime <= 6 * HOUR)).toBe(true);
  }, 60_000);
});
