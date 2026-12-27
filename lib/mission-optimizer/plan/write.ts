// Projects a solved visit into what the ascension planner stages.

import { ei } from '../../index';

import { launchTotals } from '../optimizer-views';
import type { OptimizerSolution } from '../types';

import type { HumilityVisit } from './read';
import {
  durationEnumName,
  type HumilityMissionsLaunch,
  type HumilityMissionsVisit,
  NON_HUMILITY_EGG_IDS,
  spaceshipEnumName,
  type VirtueEgg,
} from './schema';

const EGG_NAME_BY_ID = new Map<ei.Egg, VirtueEgg>(NON_HUMILITY_EGG_IDS.map(([name, id]) => [id, name]));

// One row per mission, target and capacity. The planner flies daytime and overnight launches alike, so they share a
// row.
function launchesOf(solution: OptimizerSolution): { launches: HumilityMissionsLaunch[]; gemCost: number } {
  // Launches are staged in this order, which is independent of the card's.
  const lines = launchTotals(solution, { byOvernight: false }).sort(
    (a, b) =>
      a.ship.shipType - b.ship.shipType ||
      a.ship.durationType - b.ship.durationType ||
      a.targetAfxId - b.targetAfxId ||
      Number(a.doubled) - Number(b.doubled)
  );
  const launches = lines.map(line => ({
    ship: spaceshipEnumName(line.ship.shipType),
    duration: durationEnumName(line.ship.durationType),
    targetAfxId: line.targetAfxId,
    count: line.numShipsLaunched,
    ...(line.doubled && { doubled: true as const }),
  }));
  const gemCost = lines.reduce((total, line) => total + line.ship.virtueGemCost * line.numShipsLaunched, 0);
  return { launches, gemCost };
}

function fuelRequiredOf(solution: OptimizerSolution): Partial<Record<VirtueEgg, number>> {
  const fuel: Partial<Record<VirtueEgg, number>> = {};
  for (const [egg, amount] of solution.fuelByEgg) {
    const name = EGG_NAME_BY_ID.get(egg);
    if (name !== undefined) fuel[name] = amount;
  }
  for (const [name] of NON_HUMILITY_EGG_IDS) {
    fuel[name] ??= 0;
  }
  return fuel;
}

export function projectSolvedVisit(args: { visit: HumilityVisit; solution: OptimizerSolution }): HumilityMissionsVisit {
  const { visit, solution } = args;
  const { launches, gemCost } = launchesOf(solution);
  return {
    visitId: visit.visitId,
    label: visit.label,
    launches,
    makespanSeconds: solution.timeUnitsUsed,
    fuelRequired: fuelRequiredOf(solution),
    gemCost,
  };
}
