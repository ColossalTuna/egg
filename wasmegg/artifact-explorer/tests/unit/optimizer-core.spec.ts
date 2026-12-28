// `optimizeFull` on input the UI can produce, and the numbers a player reads off its result. The quality of its plans
// is tested by the arena.

import { describe, it, expect } from 'vitest';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { computeCraftChainTree } from 'lib/mission-optimizer/optimizer-tree';
import { craftArgs, craftDag, makeNode, makeOpt } from './spec-helpers';

describe('optimizeFull', () => {
  it('handles an empty option list', async () => {
    const sol = await optimizeFull(craftArgs([], { fuelCapacity: 1000, timeCapacityPerSlot: 100 }));
    expect(sol.bestProbability).toBeCloseTo(0, 9);
    expect(sol.choiceHistory).toHaveLength(0);
    expect(sol.fuelUsed).toBeCloseTo(0, 9);
  });

  it('values direct legendary drops when crafting is impossible', async () => {
    // Fuel for 10 launches at 0.1 legendaries each: a Poisson rate of 1, so a drop probability of 1 - e^-1.
    const option = makeOpt(10, 10, [['B', 1]], [['A', 0.1]]);
    const sol = await optimizeFull(
      craftArgs([option], { recipeDag: craftDag(0), fuelCapacity: 100, timeCapacityPerSlot: 100 })
    );
    expect(sol.craftProbability).toBeCloseTo(0, 9);
    expect(sol.dropProbability).toBeCloseTo(1 - Math.exp(-1), 6);
    expect(sol.bestProbability).toBeCloseTo(1 - Math.exp(-1), 6);
  });

  it('reports owned stock separately from what the missions drop', async () => {
    // Real ids, because the craft-chain tree looks them up.
    const root = 'puzzle-cube-2';
    const leaf = 'puzzle-cube-1';
    const sol = await optimizeFull(
      craftArgs([makeOpt(0, 10, [[leaf, 1]])], {
        recipeDag: new Map([
          [root, makeNode(root, false, [[leaf, 1]], 0.1)],
          [leaf, makeNode(leaf, true)],
        ]),
        desiredArtifactNodeIds: [root],
        fuelCapacity: 1_000_000,
        timeCapacityPerSlot: 50,
        ownedStock: new Map([[leaf, 5]]),
      })
    );
    expect(sol.ownedStock.get(leaf)).toBe(5);
    // Five 10-second launches in each of three slots drop 15, on top of the 5 owned.
    expect(sol.supplyByItem.get(leaf)).toBeCloseTo(20, 9);
    const leafNode = computeCraftChainTree(sol, root, null)?.children.find(n => n.nodeId === leaf);
    expect(leafNode).toBeDefined();
    expect(leafNode!.metrics.droppedShare).toBeCloseTo(15, 9);
  });

  it('treats a NaN, negative or infinite budget as zero', async () => {
    // An empty input field arrives as NaN.
    const options = [makeOpt(10, 10, [['B', 1]]), makeOpt(0, 3, [['B', 1]])];
    for (const timeCapacityPerSlot of [NaN, -5, Infinity]) {
      const sol = await optimizeFull(craftArgs(options, { fuelCapacity: 1000, timeCapacityPerSlot }));
      expect(sol.choiceHistory).toHaveLength(0);
      expect(sol.fuelUsed).toBe(0);
      expect(sol.timeUnitsUsed).toBe(0);
      expect(Number.isFinite(sol.bestProbability)).toBe(true);
    }
    // Without fuel the zero-fuel option can still launch.
    const noFuel = await optimizeFull(craftArgs(options, { fuelCapacity: NaN, timeCapacityPerSlot: 100 }));
    expect(noFuel.fuelUsed).toBe(0);
    expect(noFuel.timeUnitsUsed).toBeLessThanOrEqual(100);
  });
});
