// The golden egg cap on crafting: the unit prices it uses, and whether the plans keep to it.

import { describe, expect, it } from 'vitest';
import { ei, getArtifactTierPropsFromId, Inventory, multiCraftCost, perfectShipsConfig, singleCraftCost } from 'lib';

import { buildRecipeDag, computeOwnedStock, computePlanCraftingCost, computeCraftUnitPrices } from '@/lib';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import type { PlanProblem } from 'lib/mission-optimizer/solver/types';
import { craftDag, craftProblem, CUBE_RUN, makeOpt, optimize } from './spec-helpers';

const Name = ei.ArtifactSpec.Name;
const Level = ei.ArtifactSpec.Level;

const cubes = buildRecipeDag(CUBE_RUN.desiredArtifactNodeIds, 30);
const ownedStock = computeOwnedStock(null, CUBE_RUN.desiredArtifactNodeIds, cubes);
const unitPrices = computeCraftUnitPrices(cubes, null);

describe('computeCraftUnitPrices', () => {
  it("prices every craftable item at the player's next craft and skips the leaves", () => {
    for (const [nodeId, node] of cubes) {
      const params = getArtifactTierPropsFromId(nodeId).recipe?.crafting_price;
      if (node.isLeaf || !params) {
        expect(unitPrices.has(nodeId)).toBe(false);
      } else {
        expect(unitPrices.get(nodeId)).toBe(singleCraftCost(params, 0));
      }
    }
  });

  it('reads the crafted count from the inventory, so earlier crafts lower the price', () => {
    // `Inventory` reads `artifactStatus.count` as the crafted count. LESSER is puzzle-cube-2.
    const inventory = new Inventory({
      artifactStatus: [
        {
          spec: { name: Name.PUZZLE_CUBE, level: Level.LESSER },
          count: 40,
          discovered: true,
          recipeDiscovered: true,
        },
      ],
    });
    const params = getArtifactTierPropsFromId('puzzle-cube-2').recipe!.crafting_price;
    const veteran = computeCraftUnitPrices(cubes, inventory);
    expect(veteran.get('puzzle-cube-2')).toBe(singleCraftCost(params, 40));
    expect(veteran.get('puzzle-cube-2')!).toBeLessThan(unitPrices.get('puzzle-cube-2')!);
  });

  it('never prices a run of crafts below what they really cost', () => {
    const params = getArtifactTierPropsFromId('puzzle-cube-3').recipe!.crafting_price;
    for (const crafts of [1, 2, 5, 20, 100]) {
      expect(unitPrices.get('puzzle-cube-3')! * crafts).toBeGreaterThanOrEqual(multiCraftCost(params, 0, crafts));
    }
  });
});

describe('optimize', () => {
  it('keeps the plan under a cap that the uncapped plan exceeds', async () => {
    const uncapped = await optimize(CUBE_RUN, perfectShipsConfig, cubes, ownedStock);
    const uncappedCost = computePlanCraftingCost(uncapped, null).total;
    expect(uncappedCost).toBeGreaterThan(0);

    const capacity = uncappedCost / 4;
    const capped = await optimize(CUBE_RUN, perfectShipsConfig, cubes, ownedStock, {
      craftBudget: { capacity, unitPrices },
    });

    // The cost can equal the cap, and the solver sums it in a different order, hence the relative epsilon.
    expect(computePlanCraftingCost(capped, null).total).toBeLessThanOrEqual(capacity * (1 + 1e-9));
    expect(capped.bestProbability).toBeLessThanOrEqual(uncapped.bestProbability + 1e-9);
  }, 60_000);
});

// An unusable capacity is an error, because planning on without a cap would hide it.
describe('the capacity of a craft budget', () => {
  it.each([-1, NaN, Infinity, -Infinity])('is rejected when it is %p', async capacity => {
    await expect(
      optimize(CUBE_RUN, perfectShipsConfig, cubes, ownedStock, { craftBudget: { capacity, unitPrices } })
    ).rejects.toThrow(/finite and non-negative/);
  });

  it('can be zero, which allows no paid crafts', async () => {
    const plan = await optimize(CUBE_RUN, perfectShipsConfig, cubes, ownedStock, {
      craftBudget: { capacity: 0, unitPrices },
    });
    expect(computePlanCraftingCost(plan, null).total).toBe(0);
  }, 60_000);
});

// The judge has its own LP, so it needs the budget row too. Without it, `reported` would count crafts the plan cannot
// afford.
describe('the judge scores against the craft budget', () => {
  const problemOf = (craftBudget?: PlanProblem['craftBudget']) =>
    craftProblem([makeOpt(1, 1, [['B', 10]])], {
      dag: craftDag(0.5),
      fuelCapacity: 60,
      timeCapacityPerSlot: 1000,
      craftBudget,
    });

  it('reports a strictly lower joint probability under a cap that binds', async () => {
    const solve = await loadHighs();
    const uncapped = solveWith(problemOf(), solve, undefined, { report: true });
    expect(uncapped.reported!.jointProbability).toBeGreaterThan(0);

    // At one golden egg per craft and a cap of one, the plan can afford a single craft, which succeeds half the time.
    const capped = solveWith(problemOf({ capacity: 1, unitPrices: new Map([['A', 1]]) }), solve, undefined, {
      report: true,
    });
    expect(capped.reported!.jointProbability).toBeLessThan(uncapped.reported!.jointProbability);
    expect(capped.reported!.jointProbability).toBeCloseTo(0.5, 9);
  }, 60_000);
});
