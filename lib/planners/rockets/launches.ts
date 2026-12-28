/** Shared launch costs and scheduling for the mission grid and staged optimizer plans. */

import { createEmptyFuelAmounts, type FuelEgg } from '@planner/types';
import {
  type Spaceship,
  type DurationType,
  SHIP_INFO,
  FUEL_REQUIREMENTS,
  getEffectiveDuration,
} from '@planner/lib/missions';
import type { MissionEntry } from './scheduler';

export interface Launch {
  ship: Spaceship;
  duration: DurationType;
  count: number;
}

/** Fuel per egg. Eggs the tank does not hold (`PROFILE.tanklessFuelEggs`) are included. */
export function fuelForLaunches(launches: readonly Launch[]): Record<FuelEgg, number> {
  const costs = createEmptyFuelAmounts();
  for (const { ship, duration, count } of launches) {
    for (const req of FUEL_REQUIREMENTS[ship][duration]) {
      costs[req.egg] += req.amount * count;
    }
  }
  return costs;
}

/** One entry per individual mission, at the durations `ftlLevel` gives them. */
export function launchEntries(launches: readonly Launch[], ftlLevel: number): MissionEntry[] {
  const entries: MissionEntry[] = [];
  for (const { ship, duration, count } of launches) {
    const durationSeconds = getEffectiveDuration(ship, duration, ftlLevel);
    for (let i = 0; i < count; i++) entries.push({ ship, duration, durationSeconds });
  }
  return entries;
}

/** Gems, at this app's ship prices. */
export function launchCost(launches: readonly Launch[]): number {
  return launches.reduce((cost, { ship, count }) => cost + SHIP_INFO[ship].price * count, 0);
}
