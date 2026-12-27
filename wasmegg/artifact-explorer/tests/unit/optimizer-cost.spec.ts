import { describe, expect, it } from 'vitest';
import { ei, getArtifactTierPropsFromId, Inventory, multiCraftCost, singleCraftCost } from 'lib';

import {
  computePlanCraftingCost,
  craftCostOf,
  craftingPriceParamsOf,
  linearCraftCost,
  previousCraftsOf,
  craftChainCost,
} from 'lib/mission-optimizer/optimizer-cost';
import { computeCraftChainTree } from 'lib/mission-optimizer/optimizer-tree';
import { lt1, lt2, lt3, lt4, makeNode, makeSolution, targetCrafts, totemDag } from './spec-helpers';
import type { RecipeDAG } from 'lib/mission-optimizer/types';

const Name = ei.ArtifactSpec.Name;
const Level = ei.ArtifactSpec.Level;

function paramsOf(nodeId: string) {
  return getArtifactTierPropsFromId(nodeId).recipe!.crafting_price;
}

// `Inventory` reads `artifactStatus.count` as the crafted count.
function inventoryWithCrafts(crafts: [ei.ArtifactSpec.Level, number][]): Inventory {
  return new Inventory({
    artifactStatus: crafts.map(([level, count]) => ({
      spec: { name: Name.LUNAR_TOTEM, level },
      count,
      discovered: true,
      recipeDiscovered: true,
    })),
  });
}

describe('craftingPriceParamsOf', () => {
  it("returns the tier's crafting price params", () => {
    expect(craftingPriceParamsOf(lt4)).toBe(paramsOf(lt4));
  });
});

describe('previousCraftsOf', () => {
  it('is 0 without an inventory', () => {
    expect(previousCraftsOf(null, lt3)).toBe(0);
  });

  it('reads the per-item crafted count from the save', () => {
    const inventory = inventoryWithCrafts([
      [Level.LESSER, 7],
      [Level.NORMAL, 3],
    ]);
    expect(previousCraftsOf(inventory, lt2)).toBe(7);
    expect(previousCraftsOf(inventory, lt3)).toBe(3);
    expect(previousCraftsOf(inventory, lt4)).toBe(0);
  });
});

describe('linearCraftCost', () => {
  const params = paramsOf(lt3);

  it("charges every craft at the player's next craft price", () => {
    for (const n of [1, 2, 5, 20]) {
      expect(linearCraftCost(params, 0, n)).toBe(n * singleCraftCost(params, 0));
    }
  });

  it('equals multiCraftCost for one craft and exceeds it for more', () => {
    expect(linearCraftCost(params, 0, 1)).toBe(multiCraftCost(params, 0, 1));
    for (const n of [2, 5, 20]) {
      expect(linearCraftCost(params, 0, n)).toBeGreaterThan(multiCraftCost(params, 0, n));
    }
  });

  it('honors the starting craft count, so earlier crafts lower the cost', () => {
    expect(linearCraftCost(params, 30, 4)).toBe(4 * singleCraftCost(params, 30));
    expect(linearCraftCost(params, 30, 4)).toBeLessThan(linearCraftCost(params, 0, 4));
  });

  it('is proportional in crafts, so a fraction costs a fraction', () => {
    expect(linearCraftCost(params, 0, 3.4)).toBeCloseTo(3.4 * singleCraftCost(params, 0), 9);
    expect(linearCraftCost(params, 0, 1.4) + linearCraftCost(params, 0, 2)).toBeCloseTo(
      linearCraftCost(params, 0, 3.4),
      9
    );
  });

  it('is monotone, with no jump at a whole craft count', () => {
    const justBelow = linearCraftCost(params, 0, 2.999);
    const at = linearCraftCost(params, 0, 3);
    const justAbove = linearCraftCost(params, 0, 3.001);
    expect(justBelow).toBeLessThanOrEqual(at);
    expect(at).toBeLessThanOrEqual(justAbove);
    expect(justAbove - justBelow).toBeLessThan(singleCraftCost(params, 3));
  });

  it('is 0 for non-positive or non-finite counts', () => {
    expect(linearCraftCost(params, 0, 0)).toBe(0);
    expect(linearCraftCost(params, 0, -2)).toBe(0);
    expect(linearCraftCost(params, 0, NaN)).toBe(0);
    expect(linearCraftCost(params, 0, Infinity)).toBe(0);
  });
});

describe('craftCostOf', () => {
  it("prices crafts from the player's own craft count for the tier", () => {
    const inventory = inventoryWithCrafts([[Level.NORMAL, 12]]);
    expect(craftCostOf(lt3, 5, inventory)).toBe(5 * singleCraftCost(paramsOf(lt3), 12));
  });

  it('is 0 for an item with no recipe', () => {
    // T1 totems are only ever dropped.
    expect(craftingPriceParamsOf(lt1)).toBeNull();
    expect(craftCostOf(lt1, 10, null)).toBe(0);
  });
});

describe('computePlanCraftingCost', () => {
  it("prices every tier of a craft chain with lib's own cost functions", () => {
    const inventory = inventoryWithCrafts([
      [Level.LESSER, 4], // lt2: 4 previous crafts
      [Level.NORMAL, 9], // lt3: 9 previous crafts
    ]);
    const solution = makeSolution({
      recipeDag: totemDag(),
      craftPrimal: new Map([
        [lt4, 2],
        [lt3, 6],
        [lt2, 3],
        [lt1, 0],
      ]),
    });

    const { total, byNode } = computePlanCraftingCost(solution, inventory);

    // Each tier has its own count of earlier crafts.
    const expected = {
      [lt4]: 2 * singleCraftCost(paramsOf(lt4), 0),
      [lt3]: 6 * singleCraftCost(paramsOf(lt3), 9),
      [lt2]: 3 * singleCraftCost(paramsOf(lt2), 4),
    };
    // The leaf has no entry, not even a zero one.
    expect(Object.fromEntries(byNode)).toEqual(expected);
    expect(total).toBe(expected[lt4] + expected[lt3] + expected[lt2]);
  });

  it('prices fractional LP craft counts proportionally', () => {
    const solution = makeSolution({
      recipeDag: totemDag(),
      craftPrimal: new Map([[lt3, 2.5]]),
    });
    const { total } = computePlanCraftingCost(solution, null);
    expect(total).toBeCloseTo(2.5 * singleCraftCost(paramsOf(lt3), 0), 9);
    expect(total).toBeGreaterThan(2 * singleCraftCost(paramsOf(lt3), 0));
    expect(total).toBeLessThan(3 * singleCraftCost(paramsOf(lt3), 0));
  });

  it('charges nothing for a plan that crafts nothing', () => {
    expect(computePlanCraftingCost(makeSolution({ recipeDag: totemDag() }), null)).toEqual({
      total: 0,
      byNode: new Map(),
    });
  });
});

describe('craftChainCost', () => {
  it('is 0 for a missing tree', () => {
    expect(craftChainCost(null)).toBe(0);
  });

  it('counts a node shared by two branches once', () => {
    // lt2 and lt3 both consume lt1, and its duplicate occurrence has the same metrics.
    const solution = makeSolution({
      recipeDag: totemDag(),
      craftPrimal: new Map([
        [lt4, 1],
        [lt3, 2],
        [lt2, 1],
      ]),
      perTarget: [targetCrafts(lt4, 1)],
    });
    const tree = computeCraftChainTree(solution, lt4, null)!;

    expect(craftChainCost(tree)).toBeCloseTo(
      singleCraftCost(paramsOf(lt4), 0) + 2 * singleCraftCost(paramsOf(lt3), 0) + singleCraftCost(paramsOf(lt2), 0),
      9
    );
  });

  it('splits shared crafts so that the target costs add up to the plan cost', () => {
    const dag: RecipeDAG = new Map([
      [lt3, makeNode(lt3, false, [[lt2, 2]])],
      [lt4, makeNode(lt4, false, [[lt2, 2]])],
      [lt2, makeNode(lt2, false, [[lt1, 2]])],
      [lt1, makeNode(lt1, true)],
    ]);
    const solution = makeSolution({
      recipeDag: dag,
      craftPrimal: new Map([
        [lt3, 1],
        [lt4, 1],
        [lt2, 4],
      ]),
      perTarget: [targetCrafts(lt3, 1), targetCrafts(lt4, 1)],
    });

    const lt3Cost = craftChainCost(computeCraftChainTree(solution, lt3, null));
    const lt4Cost = craftChainCost(computeCraftChainTree(solution, lt4, null));
    expect(lt3Cost).toBeCloseTo(craftCostOf(lt3, 1, null) + craftCostOf(lt2, 4, null) / 2, 9);
    expect(lt4Cost).toBeCloseTo(craftCostOf(lt4, 1, null) + craftCostOf(lt2, 4, null) / 2, 9);

    const { total } = computePlanCraftingCost(solution, null);
    expect(total).toBe(craftCostOf(lt3, 1, null) + craftCostOf(lt4, 1, null) + craftCostOf(lt2, 4, null));
    expect(lt3Cost + lt4Cost).toBeCloseTo(total, 9);

    expect(craftCostOf(lt2, 2, null) * 2).toBeCloseTo(craftCostOf(lt2, 4, null), 9);
  });
});
