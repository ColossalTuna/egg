// Persisted config shapes, their defaults, and the type guards for values read from localStorage.
// Importing this has no side effects, so it can be unit tested under node.

import { virtueShipGemCosts, ei } from 'lib';
import { isEffortLevel, type EffortLevel } from 'lib/mission-optimizer/effort';
import {
  newScheduleSettings,
  scheduleSettingsFieldsValid,
  type ScheduleSettings,
} from 'lib/mission-optimizer/schedule-settings';

type Spaceship = ei.MissionInfo.Spaceship;

// Per-field flags: true means use the manual value instead of the save's.
export interface OverrideFlags {
  craftingLevel: boolean;
  previousCrafts: boolean;
  epicResearchFTLLevel: boolean;
  epicResearchZerogLevel: boolean;
  shipLevels: Partial<Record<Spaceship, boolean>>;
  shipVisibility: Partial<Record<Spaceship, boolean>>;
  tankLevel: boolean;
}

export function newOverrides(): OverrideFlags {
  return {
    craftingLevel: false,
    previousCrafts: false,
    epicResearchFTLLevel: false,
    epicResearchZerogLevel: false,
    shipLevels: {},
    shipVisibility: {},
    tankLevel: false,
  };
}

export function isOverrideFlags(x: unknown): x is OverrideFlags {
  if (!x || typeof x !== 'object') return false;
  const o = x as OverrideFlags;
  return (
    typeof o.previousCrafts === 'boolean' &&
    typeof o.craftingLevel === 'boolean' &&
    typeof o.epicResearchFTLLevel === 'boolean' &&
    typeof o.epicResearchZerogLevel === 'boolean' &&
    typeof o.shipLevels === 'object' &&
    o.shipLevels !== null &&
    typeof o.shipVisibility === 'object' &&
    o.shipVisibility !== null &&
    (o.tankLevel === undefined || typeof o.tankLevel === 'boolean')
  );
}

// Manual values that are not part of ShipsConfig.
export interface ExtrasConfig {
  craftingLevel: number;
  previousCrafts: number;
  tankLevel: number;
}

export function newExtras(maxTankLevel: number): ExtrasConfig {
  return { craftingLevel: 30, previousCrafts: 0, tankLevel: maxTankLevel };
}

export function isExtrasConfig(x: unknown): x is ExtrasConfig {
  if (!x || typeof x !== 'object') return false;
  const e = x as ExtrasConfig;
  return (
    typeof e.craftingLevel === 'number' &&
    typeof e.previousCrafts === 'number' &&
    (e.tankLevel === undefined || typeof e.tankLevel === 'number')
  );
}

const DEFAULT_WAIT_TIME_DAYS = '30';

// The crafting cap until a save is loaded. `setPlayerData` replaces it with the player's balance while the cap is off.
const DEFAULT_MAX_GOLDEN_EGG_COST = 1e7;

export interface MissionFilters extends ScheduleSettings {
  effort: EffortLevel;
  // Gems all launches of the plan may cost together, at the prices ships have on the Egg of Humility. A stored
  // `maxGemCost` is ignored: it is a price limit per ship, from which no total follows.
  gemBudgetEnabled: boolean;
  gemBudget: number;
  // Golden eggs the plan's crafts may cost in total. While off, loading a save sets the amount to its balance.
  maxGoldenEggCostEnabled: boolean;
  maxGoldenEggCost: number;
  // The time budget as typed ('30', '12d12h'), parsed at use.
  waitTimeDays: string;
  // Budget against the fuel in the tank now, egg by egg, instead of the tank's capacity. Has no effect without a save
  // to read the tank from (`effectiveFuelByEggCapacity`).
  fuelFromTankContents: boolean;
}

export function newMissionFilters(): MissionFilters {
  return {
    effort: 'medium',
    gemBudgetEnabled: false,
    gemBudget: virtueShipGemCosts[ei.MissionInfo.Spaceship.ATREGGIES],
    maxGoldenEggCostEnabled: false,
    maxGoldenEggCost: DEFAULT_MAX_GOLDEN_EGG_COST,
    waitTimeDays: DEFAULT_WAIT_TIME_DAYS,
    fuelFromTankContents: false,
    ...newScheduleSettings(),
  };
}

export function isMissionFilters(x: unknown): x is MissionFilters {
  if (!x || typeof x !== 'object') return false;
  const m = x as MissionFilters;
  return (
    (m.effort === undefined || isEffortLevel(m.effort)) &&
    // Budgets must be finite and non-negative: `normalizeProblem` throws on any other crafting cap and reads any other
    // gem budget as 0.
    (m.gemBudgetEnabled === undefined || typeof m.gemBudgetEnabled === 'boolean') &&
    (m.gemBudget === undefined || (Number.isFinite(m.gemBudget) && m.gemBudget >= 0)) &&
    (m.maxGoldenEggCost === undefined || (Number.isFinite(m.maxGoldenEggCost) && m.maxGoldenEggCost >= 0)) &&
    (m.waitTimeDays === undefined || typeof m.waitTimeDays === 'string') &&
    (m.fuelFromTankContents === undefined || typeof m.fuelFromTankContents === 'boolean') &&
    scheduleSettingsFieldsValid(m)
  );
}
