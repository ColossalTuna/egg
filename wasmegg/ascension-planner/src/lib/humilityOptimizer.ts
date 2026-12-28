// The Humility visit the inline mission optimizer plans for: its settings, and what it has to spend. Must not import
// the optimizer's loot dataset, because the Rockets tab loads this module before the optimizer is opened. The part that
// needs it is in `humilityOptimizerEngine.ts`.

import { ei, fuelTankSizes, parseDurationDays } from 'lib';
import type { EffortLevel } from 'lib/mission-optimizer/effort';
import { newScheduleSettings, type ScheduleSettings } from 'lib/mission-optimizer/schedule-settings';

import { createEmptyFuelAmounts, VIRTUE_EGGS, type Action, type VirtueEgg } from '@/types';
import { humilityVisitRuns, type HumilityVisitRun } from './humilityMissions';
import { fuelStoredFor, humilitySourceTag, laterVisitTags } from './humilityMissionsStage';

// `banked` budgets the fuel in the tank at the launch. `full-tank` budgets the tank's whole capacity, and staging
// stores what is missing in earlier visits.
export type FuelBudget = 'banked' | 'full-tank';
// `plan` caps what all the launches cost together at what the visit earns.
export type GemLimit = 'plan' | 'unlimited';

export interface OptimizerVisitSettings extends ScheduleSettings {
  targetIds: string[];
  // As typed, e.g. '3d' or '36h'. Empty until the player enters one.
  duration: string;
  effort: EffortLevel;
  fuelBudget: FuelBudget;
  gemLimit: GemLimit;
  // Cap the plan's crafts at the golden eggs the save has to spend.
  capCrafting: boolean;
}

export function newVisitSettings(): OptimizerVisitSettings {
  return {
    targetIds: [],
    duration: '',
    effort: 'medium',
    fuelBudget: 'banked',
    gemLimit: 'plan',
    capCrafting: false,
    ...newScheduleSettings(),
  };
}

/** Seconds in a typed duration, or NaN if it is not a positive one. A bare number is days. */
export function durationSeconds(input: string): number {
  const seconds = parseDurationDays(input);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : NaN;
}

// Relative change in the visit's earnings beyond which its answer is solved again.
const EARNINGS_SLACK = 0.02;

export interface GemsAnswered {
  /** The budget the answer was solved with. */
  gemBudget: number;
  /** What its ships cost together. */
  gemCost: number;
  /** What the visit earned when the answer was solved, or when it was staged if that was later. */
  earned: number;
}

/**
 * The gem budget to solve with. `answered` is the current answer to the same question, if there is one. Its budget
 * stands while the earnings stay within the slack, so that a small plan edit does not replace the answer. It also
 * stands while lower earnings still pay for its ships, because a smaller budget they fit in has no better plan. Staging
 * can move the earnings a lot, by shifting the visit into or out of an earnings boost, and the panel then updates
 * `answered.earned`.
 */
export function gemBudgetToAsk(earned: number, answered?: GemsAnswered): number {
  if (!answered) return earned;
  const most = answered.earned * (1 + EARNINGS_SLACK);
  const least = Math.min(answered.gemCost, answered.earned * (1 - EARNINGS_SLACK));
  return earned >= least && earned <= most ? answered.gemBudget : earned;
}

// No Humility: the optimizer never charges it (see `makeLaunchOption` in lib/mission-optimizer/problem-inputs.ts), and
// staging works it out from this app's own fuel table.
export const NON_HUMILITY_EGG_IDS: ReadonlyArray<readonly [VirtueEgg, ei.Egg]> = [
  ['curiosity', ei.Egg.CURIOSITY],
  ['integrity', ei.Egg.INTEGRITY],
  ['resilience', ei.Egg.RESILIENCE],
  ['kindness', ei.Egg.KINDNESS],
];

/** The gems a visit has to spend on ships. */
interface VisitGems {
  visitId: string; // see `HumilityVisitRun`
  /** The gems held on arrival. 0 after a shift, which empties the bank. */
  bankValue: number;
  /** The farm's rate once it has refilled after the shift; see `earningsRateOf`. */
  earningsPerSecond: number;
}

export interface HumilityVisit extends VisitGems {
  visitIndex: number;
  label: string;
  /** Fuel in the tank for the visit's launch. */
  fuelByEgg: Map<ei.Egg, number>;
  tankLevel: number;
  epicResearchFTLLevel: number;
  epicResearchZerogLevel: number;
}

export class DamagedPlanError extends Error {}

// An imported plan keeps its stored snapshots, so a damaged one can hold anything. The planner itself always writes
// finite non-negative numbers. Reading anything else as 0 would look like a visit with nothing to spend, and the player
// would never learn that the plan is damaged.
function requireNumber(value: unknown, field: string, actionId: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new DamagedPlanError(`Action "${actionId}" has an invalid ${field}.`);
  }
  return value;
}

// Shifting resets the population to 1, so the rate at arrival is far below the farm's. A visit's rate is the highest of
// this figure over its own actions and the one before arrival, which a plan that opens on Humility does not have.
function earningsRateOf(action: Action | undefined): number {
  if (!action?.endState) return 0;
  return Math.max(
    requireNumber(action.endState.onlineEarnings, 'onlineEarnings', action.id),
    requireNumber(action.endState.offlineEarnings, 'offlineEarnings', action.id)
  );
}

/** Every Humility visit in the plan. Throws `DamagedPlanError` on the first action with a bad number. */
function readVisits(actions: readonly Action[]): VisitGems[] {
  const runs = humilityVisitRuns(actions);
  const visits: VisitGems[] = [];
  actions.forEach((action, index) => {
    const { id, endState } = action;
    if (index === runs[visits.length]?.startIndex) {
      // The tank is only checked here. `currentHumilityVisit` reads it where the launch goes.
      for (const [egg] of NON_HUMILITY_EGG_IDS) {
        requireNumber(endState.fuelTankAmounts?.[egg], `fuelTankAmounts.${egg}`, id);
      }
      requireNumber(endState.tankLevel, 'tankLevel', id);
      visits.push({
        visitId: id,
        bankValue: requireNumber(endState.bankValue, 'bankValue', id),
        earningsPerSecond: Math.max(earningsRateOf(action), earningsRateOf(actions[index - 1])),
      });
    }
    requireNumber(action.totalTimeSeconds, 'totalTimeSeconds', id);
    const visit = visits[visits.length - 1];
    if (visit && index <= runs[visits.length - 1].endIndex) {
      visit.earningsPerSecond = Math.max(visit.earningsPerSecond, earningsRateOf(action));
    }
  });
  return visits;
}

/** The gems a visit of `durationSeconds` has to spend on all its ships together. */
export function gemBudgetFor(visit: VisitGems, durationSeconds: number): number {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  return visit.bankValue + visit.earningsPerSecond * seconds;
}

export interface CurrentVisit {
  visit: HumilityVisit;
  /** Room left in the tank where the launch goes. Every egg in the tank counts, Humility included. */
  tankFree: number;
  /** Humility visits in the whole plan. */
  visitCount: number;
}

/**
 * The tank where the visit's launch goes, with the effects of this visit's staged actions undone, because restaging
 * removes those actions. The effects are read off the snapshots around each action: its payload says what was asked
 * for, and the tank may have had less.
 */
function tankWithoutStaging(actions: readonly Action[], run: HumilityVisitRun, tag: string) {
  let last = run.endIndex; // the visit's last action that staging did not add
  while (last > run.startIndex && actions[last].sourceTag === tag) last--;

  const { tankLevel, fuelTankAmounts } = actions[last].endState;
  const staged = createEmptyFuelAmounts();
  for (let i = 1; i < last; i++) {
    if (actions[i].sourceTag !== tag) continue;
    const before = actions[i - 1].endState.fuelTankAmounts;
    const after = actions[i].endState.fuelTankAmounts;
    for (const egg of VIRTUE_EGGS) staged[egg] += (after[egg] ?? 0) - (before[egg] ?? 0);
  }
  const amounts = { ...fuelTankAmounts };
  for (const egg of VIRTUE_EGGS) amounts[egg] = Math.max(0, (amounts[egg] ?? 0) - staged[egg]);
  return { tankLevel, amounts };
}

/**
 * The Humility visit at the plan's insertion point, or null if that point is not on Humility. The missions the
 * optimizer staged for this visit are left out, because restaging replaces them. Fuel stored for a later visit takes up
 * tank space but is not in this visit's budget. Throws `DamagedPlanError` if the plan holds a bad number.
 */
export function currentHumilityVisit(
  actions: readonly Action[],
  actionsBeforeInsertion: readonly Action[],
  epicResearchLevels: Record<string, number>
): CurrentVisit | null {
  const runs = humilityVisitRuns(actionsBeforeInsertion);
  const run = runs[runs.length - 1];
  if (!run || run.endIndex !== actionsBeforeInsertion.length - 1) return null;

  const tag = humilitySourceTag(run.visitId);
  const visits = readVisits(actions.filter(action => action.sourceTag !== tag));
  const visitIndex = visits.findIndex(v => v.visitId === run.visitId);
  if (visitIndex === -1) return null;

  // Not the fuel on arrival, which later actions in the visit can change, such as a launch made by hand.
  const { tankLevel, amounts } = tankWithoutStaging(actionsBeforeInsertion, run, tag);
  const held = fuelStoredFor(laterVisitTags(actions, run.visitId), actionsBeforeInsertion);
  const fuelByEgg = new Map<ei.Egg, number>();
  for (const [egg, id] of NON_HUMILITY_EGG_IDS) fuelByEgg.set(id, Math.max(0, amounts[egg] - held[egg]));
  const stored = Object.values(amounts).reduce((sum, amount) => sum + amount, 0);
  const tankFree = Math.max(0, (fuelTankSizes[tankLevel] ?? 0) - stored);

  const visit: HumilityVisit = {
    ...visits[visitIndex],
    visitIndex,
    label: `Humility #${visitIndex + 1}`,
    fuelByEgg,
    tankLevel,
    // The planner has no action that changes epic research, so the levels hold at every visit.
    epicResearchFTLLevel: epicResearchLevels.afx_mission_time ?? 0,
    epicResearchZerogLevel: epicResearchLevels.afx_mission_capacity ?? 0,
  };
  return { visit, tankFree, visitCount: visits.length };
}
