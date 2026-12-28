// The inline optimizer's request, its answer as the planner stages it, and the panel settings the store keeps across a
// reload.

// The store reads localStorage under a key with the page's path as soon as it is created, and node has neither. A plain
// object is enough, because `lib/utils.ts` indexes localStorage instead of calling its methods.
const storage: Record<string, string> = {};
const STORED = '/_humility_optimizer';
Object.assign(globalThis, { window: { location: { pathname: '/' } }, localStorage: storage });

import { readFileSync } from 'node:fs';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import { beforeEach, describe, expect, it } from 'vitest';

import { ei, Inventory, MissionType, newShipsConfig } from 'lib';
import { buildRecipeDag } from 'lib/mission-optimizer';
import { MAX_DOUBLE_CAPACITY_SECONDS } from 'lib/mission-optimizer/capacity';
import type { PlayerData } from 'lib/mission-optimizer/player-data';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import type { LaunchSolution, OptimizerSolution, SlotSummary } from 'lib/mission-optimizer/types';
import { fuelForLaunches } from 'lib/planners/rockets/launches';

import {
  currentHumilityVisit,
  gemBudgetFor,
  newVisitSettings,
  NON_HUMILITY_EGG_IDS,
  type OptimizerVisitSettings,
} from './humilityOptimizer';
import { buildRequest, projectSolvedVisit } from './humilityOptimizerEngine';
import { ALL_DURATIONS, ALL_SHIPS, DurationType, Spaceship } from './missions';
import type { Action } from '@/types';
import { useHumilityOptimizerStore } from '@/stores/humilityOptimizer';

import ProtoShip = ei.MissionInfo.Spaceship;
import ProtoDuration = ei.MissionInfo.DurationType;

const FIXTURES = new URL('./fixtures/', import.meta.url).pathname;
const { actions } = JSON.parse(readFileSync(FIXTURES + 'ascension-plan.json', 'utf8')) as { actions: Action[] };
// The plan's first Humility visit.
const { visit } = currentHumilityVisit(actions, actions.slice(0, 3), {
  afx_mission_time: 55,
  afx_mission_capacity: 8,
})!;

const player: PlayerData = {
  shipsConfig: newShipsConfig(),
  inventory: new Inventory({ inventoryItems: [] }),
  totalCraftingXp: 0,
  tankLevel: null,
  tankFuels: null,
  goldenEggs: 0,
};

const asked = (patch: Partial<OptimizerVisitSettings>): OptimizerVisitSettings => ({
  ...newVisitSettings(),
  targetIds: ['puzzle-cube-4'],
  duration: '3d',
  ...patch,
});

describe('the request the panel sends', () => {
  it('has no sleep or event field by default', () => {
    const { input } = buildRequest(visit, asked({}), player)!;
    expect('sleepSeconds' in input).toBe(false);
    expect('eventWindowSeconds' in input).toBe(false);
  });

  it('passes on the sleep and event windows, with the event capped', () => {
    const { input } = buildRequest(
      visit,
      asked({ sleepEnabled: true, sleepHours: 8, doubleCapacityEnabled: true, doubleCapacityRemaining: '3d' }),
      player
    )!;
    expect(input.sleepSeconds).toBe(8 * 3600);
    expect(input.eventWindowSeconds).toBe(MAX_DOUBLE_CAPACITY_SECONDS);
  });

  it('passes the time since waking as the wake offset, only with sleep on', () => {
    const on = buildRequest(visit, asked({ sleepEnabled: true, sleepHours: 8, hoursSinceWake: 3.5 }), player)!;
    expect(on.input.wakeOffsetSeconds).toBe(3.5 * 3600);
    const off = buildRequest(visit, asked({ sleepEnabled: false, sleepHours: 8, hoursSinceWake: 3.5 }), player)!;
    expect('wakeOffsetSeconds' in off.input).toBe(false);
    const woke = buildRequest(visit, asked({ sleepEnabled: true, sleepHours: 8 }), player)!;
    expect('wakeOffsetSeconds' in woke.input).toBe(false);
  });

  it('has no sleep field while sleep is off, whatever hours are stored', () => {
    const { input } = buildRequest(visit, asked({ sleepEnabled: false, sleepHours: 8 }), player)!;
    expect('sleepSeconds' in input).toBe(false);
  });

  it('caps what all the ships cost together at what the visit earns, unless told not to', () => {
    const earned = gemBudgetFor(visit, 3 * 86400);
    const limited = buildRequest(visit, asked({}), player)!;
    expect(limited.input.gemBudget).toBe(earned);
    expect(limited.gemBudget).toBe(earned);
    // The panel can pass a budget other than the current earnings.
    expect(buildRequest(visit, asked({}), player, 5e30)!.input.gemBudget).toBe(5e30);
    const unlimited = buildRequest(visit, asked({ gemLimit: 'unlimited' }), player)!;
    expect(unlimited.input.gemBudget).toBeUndefined();
    expect(unlimited.gemBudget).toBe(earned);
  });

  it('is null while the event is on without a valid time left', () => {
    expect(buildRequest(visit, asked({ doubleCapacityEnabled: true, doubleCapacityRemaining: 'soon' }), player)).toBe(
      null
    );
  });
});

// Built by hand, with only the fields the projection reads, so that a solver change cannot fail these tests.
function launch(
  ship: ProtoShip,
  duration: ProtoDuration,
  targetAfxId: ei.ArtifactSpec.Name,
  count: number
): LaunchSolution {
  return {
    ship: new MissionType(ship, duration),
    actualFuel: 0,
    actualFuelByEgg: new Map(),
    actualTime: 0,
    target: '',
    targetAfxId,
    numShipsLaunched: count,
    supplyVector: new Map(),
    legendarySupplyVector: new Map(),
  };
}

function solutionOf(runs: LaunchSolution[], overrides: Partial<OptimizerSolution> = {}): OptimizerSolution {
  const slots: SlotSummary[] = [{ loadSeconds: 0, rawLoadSeconds: 0, launches: [] }];
  return {
    bestProbability: 0,
    craftProbability: 0,
    dropProbability: 0,
    expectedCrafts: 0,
    fuelUsed: 0,
    fuelByEgg: new Map(),
    timeUnitsUsed: 950400,
    runningTimeSeconds: 933120,
    slots,
    choiceHistory: runs,
    expectedDrops: [],
    supplyByItem: new Map(),
    ownedStock: new Map(),
    recipeDag: new Map(),
    craftPrimal: new Map(),
    perTarget: [],
    jointProbability: 0,
    ...overrides,
  };
}

describe('the answer as the planner stages it', () => {
  const SHIP_IN_A_BOTTLE = 25 as ei.ArtifactSpec.Name;

  it("has one launch per mission, in this app's enums, with the time and gems of the whole plan", () => {
    const solution = solutionOf([
      launch(ProtoShip.ATREGGIES, ProtoDuration.EPIC, SHIP_IN_A_BOTTLE, 9),
      launch(ProtoShip.HENERPRISE, ProtoDuration.LONG, SHIP_IN_A_BOTTLE, 4),
    ]);
    const { gemCost, ...rest } = projectSolvedVisit({ visit, solution });
    expect(rest).toEqual({
      visitId: 'shift_a1b2c3d',
      label: 'Humility #1',
      launches: [
        { ship: Spaceship.HENERPRISE, duration: DurationType.LONG, targetAfxId: 25, count: 4 },
        { ship: Spaceship.ATREGGIES, duration: DurationType.EPIC, targetAfxId: 25, count: 9 },
      ],
      makespanSeconds: 950400,
    });
    // The total sums prices around 1e39, so its last bits depend on the order of the launches.
    expect(gemCost / 3.77224e39).toBeCloseTo(1, 12);
  });

  it('names the same ship and duration as the protobuf, whose duration numbers differ', () => {
    for (const ship of ALL_SHIPS) {
      for (const duration of ALL_DURATIONS) {
        const protoShip = ProtoShip[Spaceship[ship] as keyof typeof ProtoShip];
        const protoDuration = ProtoDuration[DurationType[duration] as keyof typeof ProtoDuration];
        const solution = solutionOf([launch(protoShip, protoDuration, SHIP_IN_A_BOTTLE, 1)]);
        expect(projectSolvedVisit({ visit, solution }).launches).toMatchObject([{ ship, duration }]);
      }
    }
    expect(DurationType.EPIC as number).toBe(ProtoDuration.TUTORIAL);
  });

  it('is refused if it flies a duration this app cannot plan', () => {
    const solution = solutionOf([launch(ProtoShip.CHICKEN_ONE, ProtoDuration.TUTORIAL, SHIP_IN_A_BOTTLE, 1)]);
    expect(() => projectSolvedVisit({ visit, solution })).toThrow('Unsupported mission duration "TUTORIAL".');
  });

  it('adds up launches with the same ship, duration and target', () => {
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([
        launch(ProtoShip.ATREGGIES, ProtoDuration.EPIC, SHIP_IN_A_BOTTLE, 9),
        launch(ProtoShip.ATREGGIES, ProtoDuration.EPIC, SHIP_IN_A_BOTTLE, 3),
      ]),
    });
    expect(solved.launches).toHaveLength(1);
    expect(solved.launches[0].count).toBe(12);
  });

  // A sleep-aware plan can hold one mission as a daytime entry and an overnight entry. The planner flies them alike.
  it('folds the daytime and overnight launches of one mission into one line', () => {
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf(
        [
          { ...launch(ProtoShip.HENERPRISE, ProtoDuration.SHORT, SHIP_IN_A_BOTTLE, 30), nights: 0 },
          { ...launch(ProtoShip.HENERPRISE, ProtoDuration.SHORT, SHIP_IN_A_BOTTLE, 12), nights: 1 },
        ],
        { sleepSeconds: 28800, timeUnitsUsed: 864000, runningTimeSeconds: 700000 }
      ),
    });
    expect(solved.launches).toHaveLength(1);
    expect(solved.launches[0].count).toBe(42);
    // Wall-clock seconds, nights included: how long the planner waits for the visit.
    expect(solved.makespanSeconds).toBe(864000);
  });

  // A doubled launch brings home twice as much, so it gets its own line. The planner flies the `event` and `overhang`
  // variants alike.
  it('puts doubled launches on their own line, and marks nothing in a plan without an event', () => {
    const base = launch(ProtoShip.HENERPRISE, ProtoDuration.SHORT, SHIP_IN_A_BOTTLE, 0);
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf(
        [
          { ...base, numShipsLaunched: 5, variant: 'normal' },
          { ...base, numShipsLaunched: 3, variant: 'event' },
          { ...base, numShipsLaunched: 1, variant: 'overhang' },
        ],
        { eventWindowSeconds: 172800 }
      ),
    });
    expect(solved.launches.map(l => [l.count, l.doubled])).toEqual([
      [5, undefined],
      [4, true],
    ]);
    expect('doubled' in solved.launches[0]).toBe(false);

    const plain = projectSolvedVisit({
      visit,
      solution: solutionOf([{ ...base, numShipsLaunched: 2 }]),
    });
    expect(plain.launches.some(l => 'doubled' in l)).toBe(false);
  });

  it('keeps launches of one ship at two targets apart', () => {
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([
        launch(ProtoShip.ATREGGIES, ProtoDuration.EPIC, SHIP_IN_A_BOTTLE, 9),
        launch(ProtoShip.ATREGGIES, ProtoDuration.EPIC, 27 as ei.ArtifactSpec.Name, 2),
      ]),
    });
    expect(solved.launches.map(l => [l.targetAfxId, l.count])).toEqual([
      [25, 9],
      [27, 2],
    ]);
  });
});

describe("the optimizer's fuel table", () => {
  // Relative.
  const TOLERANCE = 1e-3;

  it("charges what this app's own table does for every mission it can plan, Humility aside", () => {
    // Every ship is visible, and `showNodata` keeps the missions with few recorded drops on the menu.
    const config = { ...newShipsConfig(), showNodata: true };
    const options = enumerateLaunchOptions(config, buildRecipeDag(['puzzle-cube-4'], 1));

    const compared = new Set<string>();
    const mismatches: string[] = [];
    for (const { ship, targetAfxId, fuelByEgg } of options) {
      const solution = solutionOf([launch(ship.shipType, ship.durationType, targetAfxId, 1)]);
      const { launches } = projectSolvedVisit({ visit, solution });
      const mission = `${Spaceship[launches[0].ship]} ${DurationType[launches[0].duration]}`;
      compared.add(mission);
      const ours = fuelForLaunches(launches);
      for (const [egg, id] of NON_HUMILITY_EGG_IDS) {
        const theirs = fuelByEgg.get(id) ?? 0;
        if (Math.abs(ours[egg] - theirs) > TOLERANCE * Math.max(ours[egg], theirs, 1)) {
          mismatches.push(`${mission}: ${ours[egg]} ${egg} here, ${theirs} in the optimizer`);
        }
      }
      expect(fuelByEgg.has(ei.Egg.HUMILITY)).toBe(false);
    }
    expect(mismatches).toEqual([]);
    expect(compared.size).toBe(ALL_SHIPS.length * ALL_DURATIONS.length);
  });
});

describe("the panel's stored settings", () => {
  beforeEach(() => {
    for (const key of Object.keys(storage)) delete storage[key];
    setActivePinia(createPinia());
  });

  it('loads a visit stored without schedule settings with sleep and the event off', () => {
    const stored: Partial<OptimizerVisitSettings> = asked({});
    delete stored.sleepEnabled;
    delete stored.hoursSinceWake;
    delete stored.sleepHours;
    delete stored.doubleCapacityEnabled;
    delete stored.doubleCapacityRemaining;
    storage[STORED] = JSON.stringify({ version: 1, template: stored, visits: { [visit.visitId]: stored } });
    const settings = useHumilityOptimizerStore().settingsFor(visit);
    expect(settings).toMatchObject({
      sleepEnabled: false,
      sleepHours: 0,
      hoursSinceWake: 0,
      doubleCapacityEnabled: false,
      doubleCapacityRemaining: '48h',
    });
    expect(settings.targetIds).toEqual(['puzzle-cube-4']);
  });

  it('turns sleep on for a visit stored with sleep hours but no switch', () => {
    const asleep = { ...asked({}), sleepHours: 7 } as Partial<OptimizerVisitSettings>;
    delete asleep.sleepEnabled;
    storage[STORED] = JSON.stringify({ version: 1, template: asleep, visits: { [visit.visitId]: asleep } });
    expect(useHumilityOptimizerStore().settingsFor(visit)).toMatchObject({ sleepEnabled: true, sleepHours: 7 });
  });

  it('keeps the settings of a visit, starts the next visit from them, and clamps them on reload', async () => {
    const store = useHumilityOptimizerStore();
    store.update(visit, {
      sleepEnabled: true,
      sleepHours: 30,
      hoursSinceWake: 5.5,
      doubleCapacityEnabled: true,
      doubleCapacityRemaining: '5h',
    });
    expect(store.settingsFor({ ...visit, visitId: 'another' })).toMatchObject({
      sleepEnabled: true,
      doubleCapacityEnabled: true,
      doubleCapacityRemaining: '5h',
    });
    // A reload builds the store again from what was stored.
    await nextTick();
    setActivePinia(createPinia());
    expect(useHumilityOptimizerStore().settingsFor(visit)).toMatchObject({
      sleepEnabled: true,
      sleepHours: 16,
      hoursSinceWake: 5.5,
      doubleCapacityEnabled: true,
    });
  });
});
