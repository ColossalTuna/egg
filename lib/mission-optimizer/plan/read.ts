// Reads Humility visits and their budgets from the ascension planner's action snapshots.

import { ei } from '../../index';

import {
  AP_FTL_RESEARCH_ID,
  AP_ZEROG_RESEARCH_ID,
  NON_HUMILITY_EGG_IDS,
  type PlanSave,
  type PlanSaveAction,
} from './schema';

export interface HumilityVisit {
  // The id of the action that entered Humility, by which the planner finds the visit again.
  visitId: string;
  visitIndex: number;
  label: string;

  // Time the plan spends on Humility after arriving. 0 when it has nothing scheduled there yet.
  plannedDurationSeconds: number;

  // Fuel in the tank on arrival, Humility excluded.
  fuelByEgg: Map<ei.Egg, number>;
  tankLevel: number;
  // The gems held on arrival. 0 after a shift, which empties the bank.
  bankValue: number;
  // The farm's rate once it has refilled after the shift; see `earningsRateOf`.
  earningsPerSecond: number;

  epicResearchFTLLevel: number;
  epicResearchZerogLevel: number;
}

export class PlanSaveError extends Error {}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

// The planner always writes these as finite non-negative numbers, so anything else is a damaged plan. Reading it as 0
// would look like a visit with nothing to spend, and the player would never learn that the plan is damaged.
function requireNumber(value: unknown, field: string, actionId: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new PlanSaveError(`Action "${actionId}" has an invalid ${field}.`);
  }
  return value;
}

function secondsOf(action: PlanSaveAction): number {
  return requireNumber(action.totalTimeSeconds, 'totalTimeSeconds', action.id);
}

// Shifting resets the population to 1, so the rate at arrival is far below the farm's. A visit's rate is the highest of
// this figure over its own actions and the one before arrival, which a plan that opens on Humility does not have.
function earningsRateOf(action: PlanSaveAction | undefined): number {
  if (!action?.endState) return 0;
  return Math.max(
    requireNumber(action.endState.onlineEarnings, 'onlineEarnings', action.id),
    requireNumber(action.endState.offlineEarnings, 'offlineEarnings', action.id)
  );
}

function fuelByEggOf(action: PlanSaveAction): Map<ei.Egg, number> {
  const amounts = action.endState.fuelTankAmounts;
  const fuels = new Map<ei.Egg, number>();
  for (const [egg, id] of NON_HUMILITY_EGG_IDS) {
    fuels.set(id, requireNumber(isRecord(amounts) ? amounts[egg] : undefined, `fuelTankAmounts.${egg}`, action.id));
  }
  return fuels;
}

export function sliceHumilityVisits(save: PlanSave): HumilityVisit[] {
  // The planner has no action that changes epic research, so the initial levels hold at every visit.
  const ftl = save.initialState.epicResearchLevels?.[AP_FTL_RESEARCH_ID] ?? 0;
  const zerog = save.initialState.epicResearchLevels?.[AP_ZEROG_RESEARCH_ID] ?? 0;

  const visits: HumilityVisit[] = [];
  let current: HumilityVisit | null = null;
  let previous: PlanSaveAction | undefined;

  for (const action of save.actions) {
    const onHumility = action?.endState?.currentEgg === 'humility';

    if (!onHumility) {
      current = null;
    } else if (current === null) {
      const index = visits.length;
      current = {
        visitId: action.id,
        visitIndex: index,
        label: `Humility #${index + 1}`,
        plannedDurationSeconds: 0,
        fuelByEgg: fuelByEggOf(action),
        tankLevel: requireNumber(action.endState.tankLevel, 'tankLevel', action.id),
        bankValue: requireNumber(action.endState.bankValue, 'bankValue', action.id),
        earningsPerSecond: Math.max(earningsRateOf(action), earningsRateOf(previous)),
        epicResearchFTLLevel: ftl,
        epicResearchZerogLevel: zerog,
      };
      visits.push(current);
    } else {
      current.plannedDurationSeconds += secondsOf(action);
      current.earningsPerSecond = Math.max(current.earningsPerSecond, earningsRateOf(action));
    }

    // Read on every action, so that a damaged duration anywhere in the plan throws.
    secondsOf(action);
    previous = action;
  }

  return visits;
}

// The gems a visit of `durationSeconds` has to spend on all its ships together.
export function gemBudgetFor(visit: HumilityVisit, durationSeconds: number): number {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  return visit.bankValue + visit.earningsPerSecond * seconds;
}
