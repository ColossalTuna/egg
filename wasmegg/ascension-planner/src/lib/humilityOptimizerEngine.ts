// Builds the optimizer request for a Humility visit, with the same shared functions as the artifact explorer. This
// module pulls in the loot dataset, so only the lazily loaded optimizer panel may import it.

import { fuelTankSizes, getCraftingLevelFromXp, type ShipsConfig } from 'lib';
import { buildRecipeDag, computeCraftUnitPrices, computeOwnedStock } from 'lib/mission-optimizer';
import { EFFORT_LAUNCH_PERIOD_SECONDS } from 'lib/mission-optimizer/effort';
import { fuelingRateOfLevel } from 'lib/mission-optimizer/fueling';
import type { OptimizerRequestInput } from 'lib/mission-optimizer/optimizer-client';
import { gemBudgetFor, type HumilityVisit } from 'lib/mission-optimizer/plan/read';
import type { PlayerData } from 'lib/mission-optimizer/player-data';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { scheduleArgsOf } from 'lib/mission-optimizer/schedule-settings';

import { durationSeconds, type OptimizerVisitSettings } from './humilityOptimizer';

export interface OptimizerRequest {
  input: OptimizerRequestInput;
  timeSeconds: number;
  /** The `gemBudget` argument, also when `gemLimit` is `unlimited` and the solve ignores it. */
  gemBudget: number;
}

/**
 * The solve for one visit. Null while the settings are incomplete: no duration, no targets, or an event whose time left
 * is not a duration. `gemBudget` caps what the ships cost together, by default at what the visit earns in its duration.
 */
export function buildRequest(
  visit: HumilityVisit,
  settings: OptimizerVisitSettings,
  player: PlayerData,
  gemBudget = gemBudgetFor(visit, durationSeconds(settings.duration))
): OptimizerRequest | null {
  const timeSeconds = durationSeconds(settings.duration);
  const schedule = scheduleArgsOf(settings);
  if (!Number.isFinite(timeSeconds) || settings.targetIds.length === 0 || !schedule) return null;

  // Ship levels come from the save. Epic research comes from the plan, which has no action that changes it.
  const config: ShipsConfig = {
    ...player.shipsConfig,
    epicResearchFTLLevel: visit.epicResearchFTLLevel,
    epicResearchZerogLevel: visit.epicResearchZerogLevel,
  };
  const craftingLevel = getCraftingLevelFromXp(player.totalCraftingXp).level;
  const recipeDag = buildRecipeDag(settings.targetIds, craftingLevel, player.inventory);

  return {
    timeSeconds,
    gemBudget,
    input: {
      options: enumerateLaunchOptions(config, recipeDag, EFFORT_LAUNCH_PERIOD_SECONDS[settings.effort]),
      recipeDag,
      desiredArtifactNodeIds: [...settings.targetIds],
      fuelCapacity: fuelTankSizes[visit.tankLevel],
      // Absent: only `fuelCapacity` applies, and the optimizer splits it across the eggs as it likes.
      fuelByEggCapacity: settings.fuelBudget === 'banked' ? new Map(visit.fuelByEgg) : undefined,
      fuelingRate: fuelingRateOfLevel(visit.tankLevel),
      timeCapacityPerSlot: timeSeconds,
      ...schedule,
      ownedStock: computeOwnedStock(player.inventory, settings.targetIds, recipeDag),
      // Absent: no cap.
      gemBudget: settings.gemLimit === 'plan' ? gemBudget : undefined,
      craftBudget: settings.capCrafting
        ? { capacity: player.goldenEggs, unitPrices: computeCraftUnitPrices(recipeDag, player.inventory) }
        : undefined,
    },
  };
}
