// Builds the optimizer request for a Humility visit, with the same shared functions as the artifact explorer, and turns
// the answer into what the planner stages. This module pulls in the loot dataset, so only the lazily loaded optimizer
// panel may import it.

import { ei, fuelTankSizes, getCraftingLevelFromXp, type ShipsConfig } from 'lib';
import { buildRecipeDag, computeCraftUnitPrices, computeOwnedStock } from 'lib/mission-optimizer';
import { EFFORT_LAUNCH_PERIOD_SECONDS } from 'lib/mission-optimizer/effort';
import { fuelingRateOfLevel } from 'lib/mission-optimizer/fueling';
import type { OptimizerRequestInput } from 'lib/mission-optimizer/optimizer-client';
import { launchTotals } from 'lib/mission-optimizer/optimizer-views';
import type { PlayerData } from 'lib/mission-optimizer/player-data';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { scheduleArgsOf } from 'lib/mission-optimizer/schedule-settings';
import type { OptimizerSolution } from 'lib/mission-optimizer/types';

import type { HumilityMissionsVisit, VisitLaunch } from './humilityMissions';
import { durationSeconds, gemBudgetFor, type HumilityVisit, type OptimizerVisitSettings } from './humilityOptimizer';
import { DurationType, Spaceship } from './missions';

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

const SHIPS: Record<ei.MissionInfo.Spaceship, Spaceship> = {
  [ei.MissionInfo.Spaceship.CHICKEN_ONE]: Spaceship.CHICKEN_ONE,
  [ei.MissionInfo.Spaceship.CHICKEN_NINE]: Spaceship.CHICKEN_NINE,
  [ei.MissionInfo.Spaceship.CHICKEN_HEAVY]: Spaceship.CHICKEN_HEAVY,
  [ei.MissionInfo.Spaceship.BCR]: Spaceship.BCR,
  [ei.MissionInfo.Spaceship.MILLENIUM_CHICKEN]: Spaceship.MILLENIUM_CHICKEN,
  [ei.MissionInfo.Spaceship.CORELLIHEN_CORVETTE]: Spaceship.CORELLIHEN_CORVETTE,
  [ei.MissionInfo.Spaceship.GALEGGTICA]: Spaceship.GALEGGTICA,
  [ei.MissionInfo.Spaceship.CHICKFIANT]: Spaceship.CHICKFIANT,
  [ei.MissionInfo.Spaceship.VOYEGGER]: Spaceship.VOYEGGER,
  [ei.MissionInfo.Spaceship.HENERPRISE]: Spaceship.HENERPRISE,
  [ei.MissionInfo.Spaceship.ATREGGIES]: Spaceship.ATREGGIES,
};

// The numbers differ: 3 is EPIC in this app and TUTORIAL in the protobuf.
const DURATIONS: Record<ei.MissionInfo.DurationType, DurationType | null> = {
  [ei.MissionInfo.DurationType.TUTORIAL]: null, // not plannable, and left out of the launch menu
  [ei.MissionInfo.DurationType.SHORT]: DurationType.SHORT,
  [ei.MissionInfo.DurationType.LONG]: DurationType.LONG,
  [ei.MissionInfo.DurationType.EPIC]: DurationType.EPIC,
};

function plannerDuration(duration: ei.MissionInfo.DurationType): DurationType {
  const planned = DURATIONS[duration];
  if (planned === null) throw new Error(`Unsupported mission duration "${ei.MissionInfo.DurationType[duration]}".`);
  return planned;
}

/**
 * A solved visit as the planner stages it, with one launch per mission, target and capacity. The planner flies daytime
 * and overnight launches alike, so they share one.
 */
export function projectSolvedVisit(args: { visit: HumilityVisit; solution: OptimizerSolution }): HumilityMissionsVisit {
  const { visit, solution } = args;
  // Launches are staged in this order, which is independent of the card's.
  const lines = launchTotals(solution, { byOvernight: false }).sort(
    (a, b) =>
      a.ship.shipType - b.ship.shipType ||
      a.ship.durationType - b.ship.durationType ||
      a.targetAfxId - b.targetAfxId ||
      Number(a.doubled) - Number(b.doubled)
  );
  return {
    visitId: visit.visitId,
    label: visit.label,
    launches: lines.map(
      (line): VisitLaunch => ({
        ship: SHIPS[line.ship.shipType],
        duration: plannerDuration(line.ship.durationType),
        targetAfxId: line.targetAfxId,
        count: line.numShipsLaunched,
        ...(line.doubled && { doubled: true }),
      })
    ),
    makespanSeconds: solution.timeUnitsUsed,
    gemCost: lines.reduce((total, line) => total + line.ship.virtueGemCost * line.numShipsLaunched, 0),
  };
}
