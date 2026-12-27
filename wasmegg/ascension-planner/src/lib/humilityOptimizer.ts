// The Humility visit the inline mission optimizer plans for: its settings, and what it has to spend. Must not import
// the optimizer's loot dataset, because the Rockets tab loads this module before the optimizer is opened. The part that
// needs it is in `humilityOptimizerEngine.ts`.

import { ei, fuelTankSizes, parseDurationDays } from 'lib';
import type { EffortLevel } from 'lib/mission-optimizer/effort';
import { sliceHumilityVisits, type HumilityVisit } from 'lib/mission-optimizer/plan/read';
import { newScheduleSettings, type ScheduleSettings } from 'lib/mission-optimizer/schedule-settings';
import { NON_HUMILITY_EGG_IDS, type PlanSave } from 'lib/mission-optimizer/plan/schema';

import { createEmptyFuelAmounts, VIRTUE_EGGS, type Action } from '@/types';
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
  const arrival = actions.findIndex(action => action.id === run.visitId);
  let last = run.endIndex; // the visit's last action that staging did not add
  while (last > arrival && actions[last].sourceTag === tag) last--;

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
 * tank space but is not in this visit's budget.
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
  const save: PlanSave = {
    initialState: { epicResearchLevels },
    actions: actions.filter(action => action.sourceTag !== tag),
  };
  const visits = sliceHumilityVisits(save);
  const visit = visits.find(v => v.visitId === run.visitId);
  if (!visit) return null;

  // The reader reports the fuel on arrival. Later actions in the visit can change it, such as a launch made by hand.
  const { tankLevel, amounts } = tankWithoutStaging(actionsBeforeInsertion, run, tag);
  const held = fuelStoredFor(laterVisitTags(actions, run.visitId), actionsBeforeInsertion);
  const fuelByEgg = new Map<ei.Egg, number>();
  for (const [egg, id] of NON_HUMILITY_EGG_IDS) fuelByEgg.set(id, Math.max(0, amounts[egg] - held[egg]));
  const stored = Object.values(amounts).reduce((sum, amount) => sum + amount, 0);
  const tankFree = Math.max(0, (fuelTankSizes[tankLevel] ?? 0) - stored);

  return { visit: { ...visit, fuelByEgg, tankLevel }, tankFree, visitCount: visits.length };
}
