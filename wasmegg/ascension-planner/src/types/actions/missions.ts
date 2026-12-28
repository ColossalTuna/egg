import type { VirtueEgg } from './virtue';
import type { LaunchMissionEntry } from 'lib/planners/types/actions/missions';
export type {
  ActiveMissionInfo,
  LaunchMissionEntry,
  WaitForMissionsPayload,
} from 'lib/planners/types/actions/missions';

/**
 * Payload for launching rocket missions.
 */
export interface LaunchMissionsPayload {
  missions: LaunchMissionEntry[];
  totalTimeSeconds: number;
  totalMissions: number;
  fuelConsumed: Record<VirtueEgg, number>;
  isZeroTime?: boolean;
  /**
   * The gems are earned while the ships fly, so the launch takes the longer of saving and flying. Absent: the ships are
   * paid for before the first one goes, so it takes the sum. The mission optimizer sets this on the launches it stages,
   * because it spreads them over the visit and budgets what the visit earns in that time.
   */
  savesInFlight?: true;
}
