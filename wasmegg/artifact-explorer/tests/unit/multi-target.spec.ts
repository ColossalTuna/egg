// Which of the items a player already owns change a multi-target plan.

import { describe, it, expect } from 'vitest';
import { ei } from 'lib';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { computeOwnedStock } from '@/lib';
import { lt1, lt2, lt4, makeNode, makeOpt, totemDag, totemInventory } from './spec-helpers';
import type { OptimizerSolution, RecipeDAG } from 'lib/mission-optimizer/types';

const Name = ei.ArtifactSpec.Name;

// The totems of `totemInventory`, and three common T4.
const inventory = totemInventory({
  artifact: {
    spec: { name: Name.LUNAR_TOTEM, level: ei.ArtifactSpec.Level.GREATER, rarity: ei.ArtifactSpec.Rarity.COMMON },
  },
  quantity: 3,
});

describe('computeOwnedStock', () => {
  it('keeps a target that another target consumes, and counts every rarity of it', () => {
    const base = computeOwnedStock(inventory, [lt4, lt2], totemDag());
    // lt4 is crafted from lt2. The owned lt2 are rare, which makes no difference to crafting.
    expect(base.get(lt2)).toBe(2);
    expect(base.get(lt1)).toBe(5);
  });

  it('leaves out a target nothing consumes', () => {
    const base = computeOwnedStock(inventory, [lt4, lt2], totemDag());
    expect(base.has(lt4)).toBe(false);
  });

  it('leaves out a lone target', () => {
    const base = computeOwnedStock(inventory, [lt4], totemDag());
    expect(Object.fromEntries(base)).toEqual({ [lt1]: 5, [lt2]: 2 });
  });
});

// A = 2x B, B = 2x C, and missions drop only C. With A and B as targets, B is a nested target: an ingredient of another
// target.
function nestedDag(): RecipeDAG {
  return new Map([
    ['A', makeNode('A', false, [['B', 2]], 0.5)],
    ['B', makeNode('B', false, [['C', 2]], 0.5)],
    ['C', makeNode('C', true)],
  ]);
}

async function runNested(ownedStock: Map<string, number>, targets = ['A', 'B']) {
  return await optimizeFull({
    options: [makeOpt(1, 10, [['C', 1]], [], Name.TUNGSTEN_ANKH)],
    recipeDag: nestedDag(),
    desiredArtifactNodeIds: targets,
    fuelCapacity: 1000,
    timeCapacityPerSlot: 100,
    ownedStock,
  });
}

const targetOf = (solution: OptimizerSolution, nodeId: string) => solution.perTarget.find(t => t.nodeId === nodeId)!;

describe('owned copies of a target', () => {
  it('change nothing when no other target consumes it', async () => {
    const without = await runNested(new Map());
    const with10A = await runNested(new Map([['A', 10]]));
    expect(with10A.bestProbability).toBeCloseTo(without.bestProbability, 12);
    expect(with10A.craftProbability).toBeCloseTo(without.craftProbability, 12);
    expect(with10A.dropProbability).toBeCloseTo(without.dropProbability, 12);
    expect(with10A.jointProbability).toBeCloseTo(without.jointProbability, 12);
  });

  it('raise the joint probability through the nested target, without inflating its own crafts', async () => {
    const without = await runNested(new Map());
    const with4B = await runNested(new Map([['B', 4]]));
    expect(with4B.jointProbability).toBeGreaterThan(without.jointProbability);

    // Owned B lets the plan craft more A, and does not count as crafting B.
    const nested = targetOf(with4B, 'B');
    const baseline = targetOf(without, 'B');
    expect(nested.expectedCrafts).toBeLessThanOrEqual(with4B.supplyByItem.get('C')! / 2 + 1e-9);
    expect(nested.expectedCrafts).toBeCloseTo(baseline.expectedCrafts, 9);
    expect(nested.craftProbability).toBeLessThanOrEqual(baseline.craftProbability + 1e-9);

    // One more A for every 2 owned B.
    const parent = targetOf(with4B, 'A');
    expect(parent.expectedCrafts).toBeCloseTo(targetOf(without, 'A').expectedCrafts + 2, 9);
  });

  it('never count as an owned legendary', async () => {
    // The one mission here drops no legendaries.
    const stocked = await runNested(
      new Map([
        ['A', 10],
        ['B', 10],
        ['C', 10],
      ])
    );
    expect(stocked.dropProbability).toBe(0);
    for (const t of stocked.perTarget) expect(t.dropProbability).toBe(0);
  });
});

describe('joint probability with no targets', () => {
  it('is 0, although an empty product would be 1', async () => {
    const solution = await runNested(new Map(), []);
    expect(solution.jointProbability).toBe(0);
    expect(solution.perTarget).toEqual([]);
  });
});
