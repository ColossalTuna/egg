// The game's one fueling pad. It fuels one ship at a time for every slot, and moves every egg type at the output of the
// player's tank level (`fuelTankOutputsPerMinute` in `../missions.ts`). See `solver/SPEC.md` section 18.
//
// Stores import this file, so it must not import the loot dataset.

import { fuelTankOutputsPerMinute, fuelTankSizes } from '../missions';

// A tank level from a save or from storage can be fractional or outside the game's table. Rounds down, and holds the
// result to the levels the table has.
export function clampTankLevel(level: number): number {
  if (!Number.isFinite(level)) return 0;
  return Math.min(fuelTankSizes.length - 1, Math.max(0, Math.floor(level)));
}

// Eggs a second the pad moves at the player's tank level, whatever the plan's fuel budget is. Undefined for a level the
// game does not have, which the optimizer reads as instant fueling.
export function fuelingRateOfLevel(tankLevel: number): number | undefined {
  const perMinute = Number.isInteger(tankLevel) ? fuelTankOutputsPerMinute[tankLevel] : undefined;
  return perMinute === undefined ? undefined : perMinute / 60;
}
