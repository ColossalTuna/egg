// Uses the same fixtures as `wasmegg/artifact-explorer/tests/unit/plan-visits.spec.ts`, which checks them from the
// optimizer's side.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  fuelDrift,
  fuelShortfalls,
  HumilityMissionsError,
  humilityVisitInsertIndex,
  humilityVisitRuns,
  launchSchedule,
  resolveLaunches,
  type HumilityMissionsVisit,
  type ResolvedLaunch,
} from './humilityMissions';
import { launchMissionsExecutor } from 'lib/planners/actions/executors/launchMissions';
import { fuelForLaunches, launchCost } from 'lib/planners/rockets/launches';
import { DurationType, SHIP_INFO, Spaceship, FUEL_REQUIREMENTS } from './missions';
import { VIRTUE_EGGS } from '@/types';
import type { Action, LaunchMissionsPayload } from '@/types';

const FIXTURES = new URL('../../../artifact-explorer/tests/fixtures/', import.meta.url).pathname;

const solvedVisits = () => JSON.parse(readFileSync(FIXTURES + 'solved-visits.json', 'utf8')) as HumilityMissionsVisit[];
// A staged launch's payload, as far as its description reads it.
const launchPayloadOf = (launches: ResolvedLaunch[]): LaunchMissionsPayload => ({
  missions: launches.map(launch => ({ ...launch })),
  totalTimeSeconds: 3600,
  totalMissions: launches.reduce((n, launch) => n + launch.count, 0),
  fuelConsumed: fuelForLaunches(launches),
});
const planSave = JSON.parse(readFileSync(FIXTURES + 'ascension-plan.json', 'utf8')) as { actions: Action[] };

describe("mapping the optimizer's launches onto this app's enums", () => {
  it('reads ships and durations by name, not by number', () => {
    const [visit] = solvedVisits();
    const launches = resolveLaunches(visit);
    expect(launches).toEqual([
      { ship: Spaceship.HENERPRISE, duration: DurationType.LONG, targetAfxId: 25, count: 4 },
      { ship: Spaceship.ATREGGIES, duration: DurationType.EPIC, targetAfxId: 25, count: 9 },
    ]);
  });

  it('rejects a duration number, which means different missions here and in the protobuf', () => {
    // 3 is EPIC in this app. In the protobuf EPIC is 2 and TUTORIAL is 3.
    expect(DurationType.EPIC).toBe(3);
    const [visit] = solvedVisits();
    const withInteger = { ...visit, launches: [{ ...visit.launches[0], duration: 3 as unknown as string }] };
    expect(() => resolveLaunches(withInteger)).toThrow(HumilityMissionsError);
  });

  it('rejects a duration it cannot plan', () => {
    const [visit] = solvedVisits();
    const tutorial = { ...visit, launches: [{ ...visit.launches[0], duration: 'TUTORIAL' }] };
    expect(() => resolveLaunches(tutorial)).toThrow(/TUTORIAL/);
  });

  it('rejects an unknown ship', () => {
    const [visit] = solvedVisits();
    const bogus = { ...visit, launches: [{ ...visit.launches[0], ship: 'CHICKEN_TWELVE' }] };
    expect(() => resolveLaunches(bogus)).toThrow(/CHICKEN_TWELVE/);
  });

  it('keeps a doubled line apart from the same mission at 1x, and charges fuel for both', () => {
    const [visit] = solvedVisits();
    const line = visit.launches[0];
    const both = { ...visit, launches: [line, { ...line, count: 2, doubled: true as const }] };
    const launches = resolveLaunches(both);
    expect(launches.map(l => [l.count, l.doubled])).toEqual([
      [line.count, undefined],
      [2, true],
    ]);
    expect('doubled' in launches[0]).toBe(false);
    const single = fuelForLaunches(resolveLaunches({ ...visit, launches: [{ ...line, count: line.count + 2 }] }));
    expect(fuelForLaunches(launches)).toEqual(single);
    expect(launchMissionsExecutor.getEffectDescription(launchPayloadOf(launches))).toMatch(
      /^4× .*, 2× .* at 2× capacity \(/
    );
  });

  it('rejects a count that is not a positive safe integer', () => {
    const [visit] = solvedVisits();
    for (const count of [0, -1, 1.9, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const bad = { ...visit, launches: [{ ...visit.launches[0], count }] };
      expect(() => resolveLaunches(bad)).toThrow(HumilityMissionsError);
    }
  });
});

describe('fuel', () => {
  it("charges Humility, which the optimizer leaves out, from this app's own table", () => {
    const [visit] = solvedVisits();
    const ours = fuelForLaunches(resolveLaunches(visit));

    expect(visit.fuelRequired).not.toHaveProperty('humility');
    const expectedHumility =
      FUEL_REQUIREMENTS[Spaceship.ATREGGIES][DurationType.EPIC].find(r => r.egg === 'humility')!.amount * 9 +
      FUEL_REQUIREMENTS[Spaceship.HENERPRISE][DurationType.LONG].find(r => r.egg === 'humility')!.amount * 4;
    expect(ours.humility).toBe(expectedHumility);
    expect(ours.humility).toBeGreaterThan(0);
  });

  it('agrees with the optimizer on the four eggs it reports', () => {
    // Fails when this app's fuel table and the optimizer's no longer match.
    for (const visit of solvedVisits()) {
      expect(fuelDrift(visit, fuelForLaunches(resolveLaunches(visit)))).toEqual([]);
    }
  });

  it('reports an egg on which the two disagree', () => {
    const [visit] = solvedVisits();
    const ours = fuelForLaunches(resolveLaunches(visit));
    const drifted = { ...visit, fuelRequired: { ...visit.fuelRequired, curiosity: ours.curiosity * 1.5 } };
    expect(fuelDrift(drifted, ours)).toEqual([
      { egg: 'curiosity', ours: ours.curiosity, theirs: ours.curiosity * 1.5 },
    ]);
  });

  it('ignores differences the size of float rounding', () => {
    const [visit] = solvedVisits();
    const ours = fuelForLaunches(resolveLaunches(visit));
    const nudged = { ...visit, fuelRequired: { ...visit.fuelRequired, curiosity: ours.curiosity * (1 + 1e-12) } };
    expect(fuelDrift(nudged, ours)).toEqual([]);
  });
});

describe('finding a visit in the plan', () => {
  const actions = planSave.actions;

  const ids = (plan: Action[]) => humilityVisitRuns(plan).map(run => run.visitId);

  it('identifies a visit by the action that entered Humility, as the optimizer does', () => {
    expect(ids(actions)).toEqual(['shift_a1b2c3d', 'shift_e5e5e5e']);
    expect(ids([])).toEqual([]);
    // Two actions on Humility in a row are one visit.
    expect(ids(actions.slice(0, 3))).toEqual(['shift_a1b2c3d']);
  });

  it('finds every visit the optimizer answered', () => {
    for (const visit of solvedVisits()) expect(ids(actions)).toContain(visit.visitId);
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
    const [visit] = solvedVisits();
    const required = fuelForLaunches(resolveLaunches(visit));

    expect(fuelShortfalls(required, required)).toEqual([]);
    expect(fuelShortfalls(required, {})).toEqual(
      VIRTUE_EGGS.filter(egg => required[egg] > 0).map(egg => ({ egg, amount: required[egg] }))
    );
    const half = { ...required, curiosity: required.curiosity / 2 };
    expect(fuelShortfalls(required, half)).toContainEqual({ egg: 'curiosity', amount: required.curiosity / 2 });
  });

  it("schedules the launches at the plan's FTL level", () => {
    const [visit] = solvedVisits();
    const launches = resolveLaunches(visit);
    const totalShips = launches.reduce((sum, l) => sum + l.count, 0);

    const noFtl = launchSchedule(launches, 0);
    expect(noFtl.totalMissions).toBe(totalShips);
    expect(noFtl.totalSeconds).toBeGreaterThan(0);
    // FTL shortens every flight.
    expect(launchSchedule(launches, 60).totalSeconds).toBeLessThan(noFtl.totalSeconds);
  });

  it("prices the launch from this app's ship prices", () => {
    const [visit] = solvedVisits();
    const launches = resolveLaunches(visit);
    expect(launchCost(launches)).toBe(launches.reduce((cost, l) => cost + SHIP_INFO[l.ship].price * l.count, 0));
    expect(launchCost(launches)).toBeGreaterThan(0);
  });
});
