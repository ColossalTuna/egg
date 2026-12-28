// The request both apps post to the optimizer worker. This module pulls in the loot dataset, so import it lazily where
// the optimizer is optional.

import { ei, fuelTankSizes, type Inventory, type ShipsConfig } from '../index';
import { computeCraftUnitPrices, computeOwnedStock } from './index';
import { EFFORT_LAUNCH_PERIOD_SECONDS, type EffortLevel } from './effort';
import { fuelingRateOfLevel } from './fueling';
import type { OptimizerRequestInput } from './optimizer-client';
import { enumerateLaunchOptions } from './problem-inputs';
import type { ScheduleArgs } from './schedule-settings';
import type { LaunchOption, RecipeDAG } from './types';

export function launchMenu(config: ShipsConfig, recipeDag: RecipeDAG, effort: EffortLevel): LaunchOption[] {
  return enumerateLaunchOptions(config, recipeDag, EFFORT_LAUNCH_PERIOD_SECONDS[effort]);
}

export interface RequestParts {
  targetIds: readonly string[];
  recipeDag: RecipeDAG;
  // From `launchMenu`. Passed in so that a caller can keep the menu while only a budget changes.
  options: LaunchOption[];
  inventory: Inventory | null;
  // Sets the fuel budget and the fueling rate.
  tankLevel: number;
  // Replaces the tank's size as the fuel budget.
  fuelByEgg?: Map<ei.Egg, number>;
  timeSeconds: number;
  schedule: ScheduleArgs;
  // Gems the launches may cost together. Absent: no limit.
  gemBudget?: number;
  // Golden eggs the crafts may cost together. Absent: no limit.
  craftingBudget?: number;
}

export function buildOptimizerRequest(parts: RequestParts): OptimizerRequestInput {
  const { recipeDag, inventory, tankLevel, craftingBudget } = parts;
  const targetIds = [...parts.targetIds];
  return {
    options: parts.options,
    recipeDag,
    desiredArtifactNodeIds: targetIds,
    fuelCapacity: fuelTankSizes[tankLevel],
    fuelByEggCapacity: parts.fuelByEgg,
    fuelingRate: fuelingRateOfLevel(tankLevel),
    timeCapacityPerSlot: parts.timeSeconds,
    ...parts.schedule,
    ownedStock: computeOwnedStock(inventory, targetIds, recipeDag),
    gemBudget: parts.gemBudget,
    craftBudget:
      craftingBudget === undefined
        ? undefined
        : { capacity: craftingBudget, unitPrices: computeCraftUnitPrices(recipeDag, inventory) },
  };
}
