// A solved Humility visit in this app's terms: its launches, their fuel and schedule from this app's tables, and where
// in the plan they go.

import type { Action, VirtueEgg } from '@/types';
import { VIRTUE_EGGS } from '@/types';
import { Spaceship, DurationType, FUEL_REQUIREMENTS } from '@/lib/missions';
import { type Launch, launchEntries } from 'lib/planners/rockets/launches';
import { scheduleMissions, type ScheduleResult } from 'lib/planners/rockets/scheduler';
import type { HumilityMissionsVisit } from 'lib/mission-optimizer/plan/schema';

export type { HumilityMissionsVisit };

export class HumilityMissionsError extends Error {}

/** Ship names match the protobuf's. The type check rejects a ship number, which the enum maps back to a name. */
function shipFromName(name: string): Spaceship {
  const ship = (Spaceship as unknown as Record<string, number | undefined>)[name];
  if (typeof ship !== 'number') throw new HumilityMissionsError(`Unknown ship "${name}".`);
  return ship as Spaceship;
}

/** Durations are matched by name because the numbers differ: 3 is EPIC here and TUTORIAL in the protobuf. */
const DURATION_BY_NAME: Record<string, DurationType | undefined> = {
  SHORT: DurationType.SHORT,
  LONG: DurationType.LONG,
  EPIC: DurationType.EPIC,
};

function durationFromName(name: string): DurationType {
  const duration = DURATION_BY_NAME[name];
  if (duration === undefined) throw new HumilityMissionsError(`Unsupported mission duration "${name}".`);
  return duration;
}

export interface ResolvedLaunch extends Launch {
  targetAfxId: number;
  // Launched inside a 2x mission capacity event. Only shown to the player: this planner does not model what missions
  // bring home.
  doubled?: true;
}

export function resolveLaunches(visit: HumilityMissionsVisit): ResolvedLaunch[] {
  return visit.launches.map(({ ship: shipName, duration: durationName, targetAfxId, count, doubled }) => {
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new HumilityMissionsError(`Visit "${visit.label}" has a launch with an invalid count: ${count}.`);
    }
    const ship = shipFromName(shipName);
    const duration = durationFromName(durationName);
    if (!Array.isArray(FUEL_REQUIREMENTS[ship]?.[duration])) {
      throw new HumilityMissionsError(`Unsupported mission ${shipName} / ${durationName}.`);
    }
    return { ship, duration, targetAfxId, count, ...(doubled && { doubled: true as const }) };
  });
}

export interface FuelDrift {
  egg: VirtueEgg;
  ours: number;
  theirs: number;
}

/** Relative. */
const FUEL_DRIFT_TOLERANCE = 1e-3;

/** The eggs for which this app's fuel table and the optimizer's disagree on what the visit burns. */
export function fuelDrift(visit: HumilityMissionsVisit, ours: Record<VirtueEgg, number>): FuelDrift[] {
  const drift: FuelDrift[] = [];
  for (const egg of VIRTUE_EGGS) {
    if (egg === 'humility') continue; // the optimizer never charges it
    const theirs = visit.fuelRequired[egg];
    if (theirs === undefined) continue;
    const scale = Math.max(Math.abs(ours[egg]), Math.abs(theirs), 1);
    if (Math.abs(ours[egg] - theirs) / scale > FUEL_DRIFT_TOLERANCE) {
      drift.push({ egg, ours: ours[egg], theirs });
    }
  }
  return drift;
}

/** A run of consecutive actions on Humility. */
export interface HumilityVisitRun {
  /** The id of the run's first action. The optimizer's plan reader identifies a visit the same way. */
  visitId: string;
  /** Index of the run's last action. */
  endIndex: number;
}

export function humilityVisitRuns(actions: readonly Action[]): HumilityVisitRun[] {
  const runs: HumilityVisitRun[] = [];
  actions.forEach((action, index) => {
    if (action.endState?.currentEgg !== 'humility') return;
    const current = runs[runs.length - 1];
    if (current && current.endIndex === index - 1) current.endIndex = index;
    else runs.push({ visitId: action.id, endIndex: index });
  });
  return runs;
}

/**
 * Where the visit's launch goes: after its other actions, so their fuel and research apply. Null if there is no visit.
 */
export function humilityVisitInsertIndex(actions: readonly Action[], visitId: string): number | null {
  const run = humilityVisitRuns(actions).find(r => r.visitId === visitId);
  return run ? run.endIndex + 1 : null;
}

export interface FuelShortfall {
  egg: VirtueEgg;
  amount: number;
}

/** What the tank lacks, for each egg it holds too little of. */
export function fuelShortfalls(
  required: Record<VirtueEgg, number>,
  inTank: Partial<Record<VirtueEgg, number>>
): FuelShortfall[] {
  const shortfalls: FuelShortfall[] = [];
  for (const egg of VIRTUE_EGGS) {
    const missing = required[egg] - (inTank[egg] ?? 0);
    if (missing > 0) shortfalls.push({ egg, amount: missing });
  }
  return shortfalls;
}

/** The launches packed greedily into the mission slots, at the plan's FTL level. */
export function launchSchedule(launches: readonly ResolvedLaunch[], ftlLevel: number): ScheduleResult {
  return scheduleMissions(launchEntries(launches, ftlLevel));
}
