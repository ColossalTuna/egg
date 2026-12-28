import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  fuelShortfalls,
  humilityVisitInsertIndex,
  humilityVisitRuns,
  launchSchedule,
  type VisitLaunch,
} from './humilityMissions';
import { launchMissionsExecutor } from 'lib/planners/actions/executors/launchMissions';
import { fuelForLaunches, launchCost } from 'lib/planners/rockets/launches';
import { DurationType, SHIP_INFO, Spaceship, FUEL_REQUIREMENTS } from './missions';
import { VIRTUE_EGGS } from '@/types';
import type { Action, LaunchMissionsPayload } from '@/types';

const FIXTURES = new URL('./fixtures/', import.meta.url).pathname;

// A staged launch's payload, as far as its description reads it.
const launchPayloadOf = (launches: VisitLaunch[]): LaunchMissionsPayload => ({
  missions: launches.map(launch => ({ ...launch })),
  totalTimeSeconds: 3600,
  totalMissions: launches.reduce((n, launch) => n + launch.count, 0),
  fuelConsumed: fuelForLaunches(launches),
});
const planSave = JSON.parse(readFileSync(FIXTURES + 'ascension-plan.json', 'utf8')) as { actions: Action[] };

const HENERPRISES: VisitLaunch = {
  ship: Spaceship.HENERPRISE,
  duration: DurationType.LONG,
  targetAfxId: 25,
  count: 4,
};
const ATREGGIES: VisitLaunch = { ship: Spaceship.ATREGGIES, duration: DurationType.EPIC, targetAfxId: 25, count: 9 };
const LAUNCHES = [HENERPRISES, ATREGGIES];

describe('fuel', () => {
  it("charges Humility, which the optimizer leaves out, from this app's own table", () => {
    const expectedHumility =
      FUEL_REQUIREMENTS[Spaceship.ATREGGIES][DurationType.EPIC].find(r => r.egg === 'humility')!.amount * 9 +
      FUEL_REQUIREMENTS[Spaceship.HENERPRISE][DurationType.LONG].find(r => r.egg === 'humility')!.amount * 4;
    expect(fuelForLaunches(LAUNCHES).humility).toBe(expectedHumility);
    expect(expectedHumility).toBeGreaterThan(0);
  });

  it('is charged for doubled launches like any other, and the description tells them apart', () => {
    const both: VisitLaunch[] = [HENERPRISES, { ...HENERPRISES, count: 2, doubled: true }];
    expect(fuelForLaunches(both)).toEqual(fuelForLaunches([{ ...HENERPRISES, count: 6 }]));
    expect(launchMissionsExecutor.getEffectDescription(launchPayloadOf(both))).toMatch(
      /^4× .*, 2× .* at 2× capacity \(/
    );
  });
});

describe('finding a visit in the plan', () => {
  const actions = planSave.actions;

  const ids = (plan: Action[]) => humilityVisitRuns(plan).map(run => run.visitId);

  it('identifies a visit by the action that entered Humility', () => {
    expect(ids(actions)).toEqual(['shift_a1b2c3d', 'shift_e5e5e5e']);
    expect(ids([])).toEqual([]);
    // Two actions on Humility in a row are one visit.
    expect(ids(actions.slice(0, 3))).toEqual(['shift_a1b2c3d']);
  });

  it('puts the launch at the end of the visit, after what the plan already does there', () => {
    // The first visit is actions 1 and 2, so its launch goes before the shift away at 3.
    expect(humilityVisitInsertIndex(actions, 'shift_a1b2c3d')).toBe(3);
    // The second visit ends the plan.
    expect(humilityVisitInsertIndex(actions, 'shift_e5e5e5e')).toBe(actions.length);
    expect(humilityVisitInsertIndex(actions, 'shift_gone')).toBeNull();
  });
});

describe('what staging a visit costs', () => {
  it('stores only what the tank is short of', () => {
    const required = fuelForLaunches(LAUNCHES);

    expect(fuelShortfalls(required, required)).toEqual([]);
    expect(fuelShortfalls(required, {})).toEqual(
      VIRTUE_EGGS.filter(egg => required[egg] > 0).map(egg => ({ egg, amount: required[egg] }))
    );
    const half = { ...required, curiosity: required.curiosity / 2 };
    expect(fuelShortfalls(required, half)).toContainEqual({ egg: 'curiosity', amount: required.curiosity / 2 });
  });

  it("schedules the launches at the plan's FTL level", () => {
    const noFtl = launchSchedule(LAUNCHES, 0);
    expect(noFtl.totalMissions).toBe(4 + 9);
    expect(noFtl.totalSeconds).toBeGreaterThan(0);
    // FTL shortens every flight.
    expect(launchSchedule(LAUNCHES, 60).totalSeconds).toBeLessThan(noFtl.totalSeconds);
  });

  it("prices the launch from this app's ship prices", () => {
    expect(launchCost(LAUNCHES)).toBe(LAUNCHES.reduce((cost, l) => cost + SHIP_INFO[l.ship].price * l.count, 0));
    expect(launchCost(LAUNCHES)).toBeGreaterThan(0);
  });
});
