// The arena's contract with a candidate planner: it is handed a `PlanProblem` and returns a `PlanResult`. The harness
// reads nothing else of it, and re-computes every figure it reports. See ARENA.md.

export type { PlanProblem, PlanReport, PlanResult } from 'lib/mission-optimizer/solver/types';

import type { PlanProblem, PlanResult } from 'lib/mission-optimizer/solver/types';

// Missions in flight at once: a property of the game.
export const NUM_SLOTS = 3;

export type Planner = (problem: PlanProblem) => PlanResult;

export interface ArenaSolver {
  // Used on the command line and in result file names.
  id: string;
  // One line for the scorecard.
  description: string;
  plan: Planner;
  // What `plan` supports. Instances and checks that need an absent capability are skipped and reported as skipped.
  // A sleep window: `PlanProblem.nightsPerSlot` and `LaunchOption.nights`.
  sleepAware?: boolean;
  // A 2x window: `PlanProblem.eventWindowSeconds` and `LaunchOption.variant`.
  windowAware?: boolean;
  // Both of them in one problem.
  windowWithSleepAware?: boolean;
  // The fueling pad: `PlanProblem.fuelingRate`.
  padAware?: boolean;
}

export type Capabilities = Pick<ArenaSolver, 'sleepAware' | 'windowAware' | 'windowWithSleepAware' | 'padAware'>;

// Why an instance is not handed to a candidate with these capabilities, or undefined when it is.
export function unsupported(
  can: Capabilities,
  inst: { sleepSeconds: number; eventWindowSeconds: number; fuelingRate?: number }
): string | undefined {
  const sleep = inst.sleepSeconds > 0;
  const window = inst.eventWindowSeconds > 0;
  if (inst.fuelingRate !== undefined && !can.padAware) return 'fueling pad on, candidate not pad-aware';
  if (sleep && !can.sleepAware) return 'sleep window on, candidate not sleep-aware';
  if (window && !can.windowAware) return '2x window on, candidate not window-aware';
  if (sleep && window && !can.windowWithSleepAware)
    return 'sleep and 2x window both on, candidate supports one at a time';
  return undefined;
}
