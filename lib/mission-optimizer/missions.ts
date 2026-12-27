import { allMissionTypes, ei, MissionType } from '../index';
import DurationType = ei.MissionInfo.DurationType;

// The game's caps on the two epic researches the optimizer reads.
export const MAX_FTL_LEVEL = 60;
export const MAX_ZEROG_LEVEL = 10;

// Stale storage or a hand-edited save can hold a level past the cap. Duration falls by 1% per level, so a level of 100
// or more would give a mission no duration at all.
export function clampFTLLevel(level: number): number {
  return Number.isFinite(level) ? Math.min(MAX_FTL_LEVEL, Math.max(0, level)) : 0;
}

class ClampedMissionType extends MissionType {
  override boostedDurationSecondsAtLevel(level: number): number {
    return super.boostedDurationSecondsAtLevel(clampFTLLevel(level));
  }
}

export const missions: MissionType[] = allMissionTypes
  .filter(m => m.durationType !== DurationType.TUTORIAL)
  .map(m => new ClampedMissionType(m.shipType, m.durationType));
