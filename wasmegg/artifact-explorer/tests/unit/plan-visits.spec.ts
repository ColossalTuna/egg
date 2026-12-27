// Reading an ascension planner plan's Humility visits, and turning a solution into what the planner stages. The
// ascension planner's own specs read the same two fixtures; see the README beside them.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { ei } from 'lib';
import { MissionType } from 'lib/missions';

import { gemBudgetFor, PlanSaveError, sliceHumilityVisits } from 'lib/mission-optimizer/plan/read';
import { projectSolvedVisit } from 'lib/mission-optimizer/plan/write';
import type { HumilityMissionsVisit, PlanSave } from 'lib/mission-optimizer/plan/schema';
import type { LaunchSolution, OptimizerSolution, SlotSummary } from 'lib/mission-optimizer/types';

const FIXTURES = new URL('../fixtures/', import.meta.url).pathname;

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(FIXTURES + name, 'utf8'));
}

const planSave = () => fixture('ascension-plan.json') as PlanSave;
const solvedVisits = fixture('solved-visits.json') as HumilityMissionsVisit[];

function planWith(actionId: string, patch: { totalTimeSeconds?: unknown; endState?: Record<string, unknown> }) {
  const plan = planSave();
  return {
    ...plan,
    actions: plan.actions.map(action =>
      action.id === actionId ? { ...action, ...patch, endState: { ...action.endState, ...patch.endState } } : action
    ),
  } as PlanSave;
}

describe("reading a plan's Humility visits", () => {
  it('slices one visit per run on Humility, keyed on the action that entered it', () => {
    const visits = sliceHumilityVisits(planSave());
    expect(visits.map(v => v.visitId)).toEqual(['shift_a1b2c3d', 'shift_e5e5e5e']);
    expect(visits.map(v => v.visitIndex)).toEqual([0, 1]);
  });

  it("reads each visit's budgets from the action that starts it", () => {
    const [first, second] = sliceHumilityVisits(planSave());

    // The tank grows between the two visits, so one figure for the plan would be wrong for one of them. Epic research
    // has no action, so it is the same for the whole plan.
    expect(first.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(4.5e14);
    expect(second.fuelByEgg.get(ei.Egg.CURIOSITY)).toBe(8e14);
    expect(first.tankLevel).toBe(6);
    expect(second.tankLevel).toBe(7);
    expect(first.epicResearchFTLLevel).toBe(55);
    expect(second.epicResearchFTLLevel).toBe(55);
  });

  it('leaves Humility out of the fuel budget, as the optimizer does', () => {
    for (const visit of sliceHumilityVisits(planSave())) {
      expect(visit.fuelByEgg.has(ei.Egg.HUMILITY)).toBe(false);
      expect([...visit.fuelByEgg.keys()].sort()).toEqual(
        [ei.Egg.CURIOSITY, ei.Egg.INTEGRITY, ei.Egg.RESILIENCE, ei.Egg.KINDNESS].sort()
      );
    }
  });

  it('counts the time the plan already spends on Humility after arriving', () => {
    const [first, second] = sliceHumilityVisits(planSave());
    expect(first.plannedDurationSeconds).toBe(86400);
    // Nothing is scheduled there yet, which is the usual state before the optimizer runs.
    expect(second.plannedDurationSeconds).toBe(0);
  });

  it('counts an action shorter than a second', () => {
    const [first] = sliceHumilityVisits(planWith('wait_b1b1b1b', { totalTimeSeconds: 0.25 }));
    expect(first.plannedDurationSeconds).toBe(0.25);
  });

  it('ignores the one-chicken earnings rate recorded on the arriving shift', () => {
    // `shift` sets the population to 1, so in a real plan the arrival snapshot has a rate far below the farm's. The
    // fixture's rates are flat, so it is set here.
    const plan = planSave();
    const troughed = {
      ...plan,
      actions: plan.actions.map(a =>
        a.endState.currentEgg === 'humility' && a.type === 'shift'
          ? { ...a, endState: { ...a.endState, onlineEarnings: 6e19, offlineEarnings: 4e19 } }
          : a
      ),
    };
    const [first, second] = sliceHumilityVisits(troughed);

    // Visit 1 has later actions, which record the real rate.
    expect(first.earningsPerSecond).toBe(5e33);
    // Visit 2 is the shift alone, so the rate comes from the action before it.
    expect(second.plannedDurationSeconds).toBe(0);
    expect(second.earningsPerSecond).toBe(7e33);
  });

  it('reads a plan whose first action is already on Humility', () => {
    // There is no earlier action to take a rate from.
    const plan = planSave();
    const arrival = plan.actions.find(a => a.id === 'shift_a1b2c3d')!;
    const [first] = sliceHumilityVisits({ ...plan, actions: [arrival, ...plan.actions.slice(2)] });

    expect(first.visitId).toBe('shift_a1b2c3d');
    expect(first.earningsPerSecond).toBe(5e33);
  });

  it('takes the better of the two earnings rates', () => {
    // In the fixture the online rate is always the higher one.
    const offlineWins = planWith('wait_b1b1b1b', { endState: { onlineEarnings: 1e30, offlineEarnings: 8e33 } });
    expect(sliceHumilityVisits(offlineWins)[0].earningsPerSecond).toBe(8e33);
  });

  it('reads absent epic research as level zero', () => {
    // The planner omits the whole map when no epic research was bought.
    const [first] = sliceHumilityVisits({ ...planSave(), initialState: {} } as unknown as PlanSave);
    expect(first.epicResearchFTLLevel).toBe(0);
    expect(first.epicResearchZerogLevel).toBe(0);
  });

  // The planner always writes these fields as non-negative numbers, so anything else is a damaged plan. Reading it as
  // zero would give the visit an empty budget without telling the player.
  it.each([
    ['tankLevel', { endState: { tankLevel: undefined } }],
    ['bankValue', { endState: { bankValue: null } }],
    ['onlineEarnings', { endState: { onlineEarnings: 'a lot' } }],
    ['fuelTankAmounts.curiosity', { endState: { fuelTankAmounts: { curiosity: -1 } } }],
    ['totalTimeSeconds', { totalTimeSeconds: -3600 }],
  ])('rejects an unreadable %s', (field, patch) => {
    const read = () => sliceHumilityVisits(planWith('shift_a1b2c3d', patch));
    expect(read).toThrow(PlanSaveError);
    expect(read).toThrow(`"shift_a1b2c3d" has an invalid ${field}`);
  });
});

describe('what a visit has to spend on ships', () => {
  it('is the bank on arrival plus what the visit earns', () => {
    const [first] = sliceHumilityVisits(planSave());
    expect(gemBudgetFor(first, 86400) / (1.9e39 + 5e33 * 86400)).toBeCloseTo(1, 12);
    expect(gemBudgetFor(first, 0)).toBe(1.9e39);
  });

  it('is the bank alone when the duration it is given is unusable', () => {
    const [first] = sliceHumilityVisits(planSave());
    expect(gemBudgetFor(first, -86400)).toBe(first.bankValue);
    expect(gemBudgetFor(first, Number.NaN)).toBe(first.bankValue);
    // A fraction of a second still earns.
    expect(gemBudgetFor(first, 0.5)).toBe(first.bankValue + first.earningsPerSecond * 0.5);
  });
});

// Built by hand, with only the fields the projection reads, so that a solver change cannot fail these tests.
function launch(
  ship: ei.MissionInfo.Spaceship,
  duration: ei.MissionInfo.DurationType,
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

describe('projecting an answer into what the planner stages', () => {
  const Spaceship = ei.MissionInfo.Spaceship;
  const DurationType = ei.MissionInfo.DurationType;
  const SHIP_IN_A_BOTTLE = 25 as ei.ArtifactSpec.Name;

  it('reproduces the checked-in answer for the first visit', () => {
    const [visit] = sliceHumilityVisits(planSave());
    const expected = solvedVisits[0];

    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf(
        [
          launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 9),
          launch(Spaceship.HENERPRISE, DurationType.LONG, SHIP_IN_A_BOTTLE, 4),
        ],
        {
          fuelByEgg: new Map([
            [ei.Egg.CURIOSITY, 5.3e14],
            [ei.Egg.RESILIENCE, 4e14],
            [ei.Egg.KINDNESS, 7.35e14],
          ]),
        }
      ),
    });

    // The gem total sums prices around 1e39, so its last bits depend on the order of the launches.
    const { gemCost, ...solvedRest } = solved;
    const { gemCost: expectedGemCost, ...expectedRest } = expected;
    expect(solvedRest).toEqual(expectedRest);
    expect(Math.abs(gemCost / expectedGemCost - 1)).toBeLessThan(1e-12);
  });

  it('writes ships and durations as enum names', () => {
    // The planner numbers durations SHORT=1, LONG=2, EPIC=3 and the protobuf numbers them from zero, so an integer
    // would name a different duration on each side.
    const [visit] = sliceHumilityVisits(planSave());
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 1)]),
    });
    expect(solved.launches[0].ship).toBe('ATREGGIES');
    expect(solved.launches[0].duration).toBe('EPIC');
    // Targets stay numeric, because both sides use the protobuf's enum.
    expect(solved.launches[0].targetAfxId).toBe(25);
  });

  it('adds up launches with the same ship, duration and target', () => {
    const [visit] = sliceHumilityVisits(planSave());
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([
        launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 9),
        launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 3),
      ]),
    });
    expect(solved.launches).toHaveLength(1);
    expect(solved.launches[0].count).toBe(12);
  });

  // A sleep-aware plan can hold one mission as a daytime entry and an overnight entry. The planner flies them alike.
  it('folds the daytime and overnight launches of one mission into one line', () => {
    const [visit] = sliceHumilityVisits(planSave());
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf(
        [
          { ...launch(Spaceship.HENERPRISE, DurationType.SHORT, SHIP_IN_A_BOTTLE, 30), nights: 0 },
          { ...launch(Spaceship.HENERPRISE, DurationType.SHORT, SHIP_IN_A_BOTTLE, 12), nights: 1 },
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
    const [visit] = sliceHumilityVisits(planSave());
    const base = launch(Spaceship.HENERPRISE, DurationType.SHORT, SHIP_IN_A_BOTTLE, 0);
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
    const [visit] = sliceHumilityVisits(planSave());
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([
        launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 9),
        launch(Spaceship.ATREGGIES, DurationType.EPIC, 27 as ei.ArtifactSpec.Name, 2),
      ]),
    });
    expect(solved.launches.map(l => [l.targetAfxId, l.count])).toEqual([
      [25, 9],
      [27, 2],
    ]);
  });

  it('writes no Humility fuel, which the planner adds from its own table', () => {
    const [visit] = sliceHumilityVisits(planSave());
    const solved = projectSolvedVisit({
      visit,
      solution: solutionOf([launch(Spaceship.ATREGGIES, DurationType.EPIC, SHIP_IN_A_BOTTLE, 1)], {
        // `problem-inputs.ts` strips Humility, so a real solution has no such entry. Passed on, it would be counted
        // twice.
        fuelByEgg: new Map([
          [ei.Egg.HUMILITY, 7.5e13],
          [ei.Egg.CURIOSITY, 5e13],
        ]),
      }),
    });
    expect(solved.fuelRequired).not.toHaveProperty('humility');
    expect(solved.fuelRequired.curiosity).toBe(5e13);
  });
});
