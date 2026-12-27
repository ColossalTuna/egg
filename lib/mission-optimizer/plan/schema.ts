// What the mission optimizer reads off an ascension planner plan, and the answer the planner stages back into it. Ships
// and durations are passed as enum names, because the planner numbers durations differently from protobuf (EPIC is 3
// there and 2 here).

import { ei } from '../../index';

export type VirtueEgg = 'curiosity' | 'integrity' | 'humility' | 'resilience' | 'kindness';

// No Humility: no `LaunchOption` charges it (see `makeLaunchOption` in problem-inputs.ts), and the planner works it out
// from its own table when staging.
export const NON_HUMILITY_EGG_IDS: ReadonlyArray<readonly [VirtueEgg, ei.Egg]> = [
  ['curiosity', ei.Egg.CURIOSITY],
  ['integrity', ei.Egg.INTEGRITY],
  ['resilience', ei.Egg.RESILIENCE],
  ['kindness', ei.Egg.KINDNESS],
];

// ---------------------------------------------------------------------------
// A plan, narrowed to what the reader looks at
// ---------------------------------------------------------------------------

export interface PlanSaveEndState {
  tankLevel: number;
  fuelTankAmounts: Partial<Record<VirtueEgg, number>>;
  bankValue: number;
  onlineEarnings: number;
  offlineEarnings: number;
  currentEgg: VirtueEgg;
}

export interface PlanSaveAction {
  id: string;
  type: string;
  totalTimeSeconds: number;
  endState: PlanSaveEndState;
}

export interface PlanSave {
  initialState: {
    epicResearchLevels: Record<string, number>;
  };
  actions: PlanSaveAction[];
}

// Keys of `initialState.epicResearchLevels`.
export const AP_FTL_RESEARCH_ID = 'afx_mission_time';
export const AP_ZEROG_RESEARCH_ID = 'afx_mission_capacity';

// ---------------------------------------------------------------------------
// A solved visit, as staged
// ---------------------------------------------------------------------------

// One launch line. A visit has at most one per ship, duration, target and capacity.
export interface HumilityMissionsLaunch {
  ship: string; // ei.MissionInfo.Spaceship name
  duration: string; // ei.MissionInfo.DurationType name
  targetAfxId: ei.ArtifactSpec.Name;
  count: number;
  // Launched inside a 2x mission capacity event. Absent on a 1x line.
  doubled?: true;
}

export interface HumilityMissionsVisit {
  // The id of the action that entered Humility: a shift, or the `start_ascension` of a plan that starts there.
  visitId: string;
  label: string;

  launches: HumilityMissionsLaunch[];

  // How long the planner waits the visit out: `OptimizerSolution.timeUnitsUsed`, in wall-clock seconds, nights
  // included.
  makespanSeconds: number;
  // Only a cross-check: the planner charges its own table's figures.
  fuelRequired: Partial<Record<VirtueEgg, number>>;
  gemCost: number; // of every launch together
}

// ---------------------------------------------------------------------------
// Enum names
// ---------------------------------------------------------------------------

export function spaceshipEnumName(ship: ei.MissionInfo.Spaceship): string {
  const name = ei.MissionInfo.Spaceship[ship];
  if (name === undefined) throw new Error(`unknown spaceship ${ship}`);
  return name;
}

export function durationEnumName(duration: ei.MissionInfo.DurationType): string {
  const name = ei.MissionInfo.DurationType[duration];
  if (name === undefined) throw new Error(`unknown duration type ${duration}`);
  return name;
}
