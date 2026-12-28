// Recipe DAG construction and launch option enumeration for the optimizer.

import { missions } from './missions';
import { ei, getArtifactTierPropsFromId, getArtifactName, ShipsConfig, type MissionType } from '../index';

import type { DAGChildRef, DAGNode, LaunchOption, RecipeDAG } from './types';
import { getMissionLootData, MIN_LEGENDARY_OBSERVATIONS } from './loot';
import { Ingredient } from '../artifacts/data-json';

// A target with fewer launches than this behind its recorded drops has too little data to plan on.
const MIN_RECORDED_LAUNCHES = 20;

const sum = (counts: number[]): number => counts.reduce((total, count) => total + count);

export function generateRecipeDag(id: string, recipeDag: RecipeDAG) {
  if (recipeDag.has(id)) return;

  const artifactData = getArtifactTierPropsFromId(id);

  const artifactIngredients = artifactData.recipe?.ingredients ?? [];

  const dagNode: DAGNode = {
    id,
    isLeaf: !artifactData.craftable,
    children: artifactIngredients.map(
      (ingredient: Ingredient): DAGChildRef => ({
        nodeId: ingredient.id,
        qty: ingredient.count,
      })
    ),
    legendaryCraftProbability: 0, // `buildRecipeDag` sets this on the targets.
  };

  recipeDag.set(id, dagNode);

  for (const ingredient of artifactIngredients) {
    generateRecipeDag(ingredient.id, recipeDag);
  }
}

// The launch menu: each mission of each visible ship at each useful target, costed per ship. A mission counts as at
// least `launchPeriodSeconds` long.
export function enumerateLaunchOptions(
  playerConfig: ShipsConfig,
  dag: RecipeDAG,
  launchPeriodSeconds = 0
): LaunchOption[] {
  const options: LaunchOption[] = [];

  // Targeting a mission boosts a whole artifact family.
  const dagAfxIds = new Set<ei.ArtifactSpec.Name>();
  for (const nodeId of dag.keys()) {
    dagAfxIds.add(getArtifactTierPropsFromId(nodeId).afx_id);
  }

  for (const mission of missions) {
    if (!playerConfig.shipVisibility[mission.shipType]) continue;

    const missionData = getMissionLootData(mission.missionTypeId);
    const levelLootData = missionData.levels[playerConfig.shipLevels[mission.shipType]];
    const missionCapacity = mission.boostedCapacity(playerConfig);

    const applicableTargets = mission.isFTL
      ? levelLootData.targets
      : levelLootData.targets.filter(target => target.targetAfxId === ei.ArtifactSpec.Name.UNKNOWN);

    // Targets outside the recipe are interchangeable, so only the one with the most recorded drops is kept.
    let bestNonDagTarget: (typeof applicableTargets)[number] | undefined;
    for (const target of applicableTargets) {
      if (target.targetAfxId === ei.ArtifactSpec.Name.UNKNOWN) continue;
      if (dagAfxIds.has(target.targetAfxId)) continue;
      if (bestNonDagTarget === undefined || target.totalDrops > bestNonDagTarget.totalDrops) {
        bestNonDagTarget = target;
      }
    }

    for (const target of applicableTargets) {
      // Without recorded drops every rate below would be 0 / 0.
      if (!(target.totalDrops > 0)) continue;

      // Divided by the most a launch can bring home, so this is the fewest launches the drops can have come from.
      // `missionDataNotEnough` divides by the base capacity, which overestimates them.
      const fewestLaunches = target.totalDrops / mission.maxBoostedCapacity();
      if (fewestLaunches < MIN_RECORDED_LAUNCHES && !playerConfig.showNodata) continue;

      const outsideDag = target.targetAfxId !== ei.ArtifactSpec.Name.UNKNOWN && !dagAfxIds.has(target.targetAfxId);
      if (outsideDag && target !== bestNonDagTarget) continue;

      const option = makeLaunchOption(mission, target.targetAfxId, playerConfig, launchPeriodSeconds);
      for (const item of target.items) {
        const expectedDropsPerShip = (sum(item.counts) / target.totalDrops) * missionCapacity;
        option.supplyVector.set(item.itemId, expectedDropsPerShip);

        if (dag.has(item.itemId)) {
          const observed = item.counts[3];
          const legendaryCount = observed >= MIN_LEGENDARY_OBSERVATIONS || playerConfig.showNodata ? observed : 0;
          const legendaryRate = (legendaryCount / target.totalDrops) * missionCapacity;

          option.yieldVector.set(item.itemId, expectedDropsPerShip);
          option.legendaryYieldVector.set(item.itemId, legendaryRate);
        }
      }

      options.push(option);
    }
  }

  return options;
}

function makeLaunchOption(
  mission: MissionType,
  target: ei.ArtifactSpec.Name,
  playerConfig: ShipsConfig,
  launchPeriodSeconds: number
): LaunchOption {
  // Humility fuel is free on the Path of Virtue. It is stripped only here, and everything downstream relies on it never
  // appearing in a `LaunchOption`.
  const fuels = mission.virtueFuels.filter(fuel => fuel.egg !== ei.Egg.HUMILITY);
  const rawTime = mission.boostedDurationSeconds(playerConfig);

  return {
    id: `${mission.missionTypeId}::${target}`,
    ship: mission,
    target: getArtifactName(target),
    targetAfxId: target,
    actualFuel: fuels.reduce((total, fuel) => total + fuel.amount, 0),
    actualTime: Math.max(rawTime, launchPeriodSeconds),
    rawTime,
    fuelByEgg: new Map(fuels.map(fuel => [fuel.egg, fuel.amount])),
    cost: mission.virtueGemCost,
    supplyVector: new Map(),
    yieldVector: new Map(),
    legendaryYieldVector: new Map(),
  };
}
