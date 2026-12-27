// What the optimizer reads off a player's save: ships, inventory, crafting progress and the virtue tank.

import {
  ei,
  Inventory,
  newShipsConfig,
  shipLevelLaunchPointThresholds,
  spaceshipList,
  type ShipsConfig,
} from '../index';

import { clampTankLevel } from './fueling';

import Spaceship = ei.MissionInfo.Spaceship;
import DurationType = ei.MissionInfo.DurationType;

export interface PlayerData {
  // `targets` and `showNodata` are not in a save, so they keep `newShipsConfig`'s defaults.
  shipsConfig: ShipsConfig;
  inventory: Inventory;
  totalCraftingXp: number;
  tankLevel: number | null;
  // What the virtue tank holds, per egg. Null when the save carries no readable tank, so that a per-egg budget is
  // unavailable instead of empty.
  tankFuels: Map<ei.Egg, number> | null;
  // Lifetime earned less lifetime spent.
  goldenEggs: number;
}

function computeShipLevelFromPoints(shipType: Spaceship, tenths: number): number {
  const thresholds = shipLevelLaunchPointThresholds(shipType);
  const unreached = thresholds.findIndex(threshold => tenths < Math.round(threshold * 10));
  return unreached === -1 ? thresholds.length - 1 : Math.max(0, unreached - 1);
}

// `virtue.afx.tankFuels` is positional, with the virtue eggs at indices 20-24. Humility, at 22, is left out because no
// `LaunchOption` charges it (see `makeLaunchOption` in problem-inputs.ts).
const VIRTUE_TANK_FUEL_INDICES: ReadonlyArray<readonly [ei.Egg, number]> = [
  [ei.Egg.CURIOSITY, 20],
  [ei.Egg.INTEGRITY, 21],
  [ei.Egg.RESILIENCE, 23],
  [ei.Egg.KINDNESS, 24],
];

function readVirtueTankFuels(backup: ei.IBackup): Map<ei.Egg, number> | null {
  const tankFuels = backup.virtue?.afx?.tankFuels;
  // An old or partial save can be too short to hold the virtue eggs, which does not mean the tank is empty.
  if (!tankFuels || tankFuels.length <= 24) return null;
  const fuels = new Map<ei.Egg, number>();
  for (const [egg, index] of VIRTUE_TANK_FUEL_INDICES) {
    const amount = tankFuels[index];
    fuels.set(egg, Number.isFinite(amount) && amount > 0 ? amount : 0);
  }
  return fuels;
}

// Null when the backup has no game or artifacts database to read.
export function readPlayerData(backup: ei.IBackup): PlayerData | null {
  if (!backup.game || !backup.artifactsDb) return null;

  const shipsConfig = newShipsConfig(backup.game);
  // The save arrives through `toObject`, which drops unset fields, so a research entry stored without a level is
  // undefined here. It means 0. Left undefined it would make every capacity NaN, and the solver silently drops those
  // yields.
  shipsConfig.epicResearchFTLLevel ??= 0;
  shipsConfig.epicResearchZerogLevel ??= 0;

  // Launch points in tenths. In points, 25 LONG missions at 1.4 each sum to 34.999999999999986 and miss a threshold of
  // 35 points, while in tenths they are exactly 350. A ship the player has never launched has no entry.
  const launchPointTenths: Partial<Record<Spaceship, number>> = {};

  const missions = (backup.artifactsDb.missionArchive ?? [])
    .concat(backup.artifactsDb.missionInfos ?? [])
    .filter(m => (m.status ?? 0) >= ei.MissionInfo.Status.EXPLORING);

  for (const mission of missions) {
    const ship = mission.ship!;
    let tenths = 10;
    if (mission.durationType === DurationType.LONG) tenths = 14;
    else if (mission.durationType === DurationType.EPIC) tenths = 18;
    launchPointTenths[ship] = (launchPointTenths[ship] ?? 0) + tenths;
  }

  for (const shipType of spaceshipList) {
    shipsConfig.shipLevels[shipType] = computeShipLevelFromPoints(shipType, launchPointTenths[shipType] ?? 0);
    shipsConfig.shipVisibility[shipType] =
      shipType === Spaceship.CHICKEN_ONE || launchPointTenths[shipType] !== undefined;
  }

  const inventory = new Inventory(backup.artifactsDb, { virtue: true });
  for (const item of backup.artifactsDb.virtueAfxDb?.artifactStatus || []) {
    inventory.getItem(item.spec!).crafted += item.count!;
  }

  return {
    shipsConfig,
    inventory,
    totalCraftingXp: Math.floor(backup.artifacts?.craftingXp ?? 0),
    tankLevel: backup.artifacts?.tankLevel == null ? null : clampTankLevel(backup.artifacts.tankLevel),
    tankFuels: readVirtueTankFuels(backup),
    goldenEggs: Math.max(0, (backup.game.goldenEggsEarned ?? 0) - (backup.game.goldenEggsSpent ?? 0)),
  };
}
