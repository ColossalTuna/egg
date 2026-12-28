// A solved Humility visit in this app's terms: its launches, their fuel and schedule from this app's tables, and where
// in the plan they go.

import type { Action, VirtueEgg } from '@/types';
import { VIRTUE_EGGS } from '@/types';
import { type Launch, launchEntries } from 'lib/planners/rockets/launches';
import { scheduleMissions, type ScheduleResult } from 'lib/planners/rockets/scheduler';

export class HumilityMissionsError extends Error {}

export interface VisitLaunch extends Launch {
  targetAfxId: number;
  // Launched inside a 2x mission capacity event. Only shown to the player: this planner does not model what missions
  // bring home.
  doubled?: true;
}

export interface HumilityMissionsVisit {
  visitId: string; // see `HumilityVisitRun`
  label: string;
  /** At most one per ship, duration, target and capacity. */
  launches: VisitLaunch[];
  /** How long the plan waits the visit out, in wall-clock seconds, nights included. */
  makespanSeconds: number;
  /** Gems for every launch together. */
  gemCost: number;
}

/** A run of consecutive actions on Humility. */
export interface HumilityVisitRun {
  /** The id of the run's first action: a shift, or the `start_ascension` of a plan that starts on Humility. */
  visitId: string;
  startIndex: number;
  /** Index of the run's last action. */
  endIndex: number;
}

export function humilityVisitRuns(actions: readonly Action[]): HumilityVisitRun[] {
  const runs: HumilityVisitRun[] = [];
  actions.forEach((action, index) => {
    if (action.endState?.currentEgg !== 'humility') return;
    const current = runs[runs.length - 1];
    if (current && current.endIndex === index - 1) current.endIndex = index;
    else runs.push({ visitId: action.id, startIndex: index, endIndex: index });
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
export function launchSchedule(launches: readonly VisitLaunch[], ftlLevel: number): ScheduleResult {
  return scheduleMissions(launchEntries(launches, ftlLevel));
}
