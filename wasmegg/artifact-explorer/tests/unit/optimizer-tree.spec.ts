// The recipe, inventory and craft-chain trees of the card, over hand-built DAGs of the lunar totem tiers.

import { describe, expect, it } from 'vitest';
import { getArtifactTierPropsFromId, singleCraftCost } from 'lib';

import {
  buildRecipeTree,
  computeCanonicalOccurrence,
  computeCraftChainTree,
  computeInventoryTree,
} from 'lib/mission-optimizer/optimizer-tree';
import { lt1, lt2, lt3, lt4, makeNode, makeSolution, targetCrafts, totemDag, totemInventory } from './spec-helpers';
import type { RecipeDAG } from 'lib/mission-optimizer/types';

// Two targets that share a leaf: lt3 = 3x lt1 and lt2 = 2x lt1.
function sharedLeafDag(): RecipeDAG {
  return new Map([
    [lt3, makeNode(lt3, false, [[lt1, 3]])],
    [lt2, makeNode(lt2, false, [[lt1, 2]])],
    [lt1, makeNode(lt1, true)],
  ]);
}

function childOf<T extends { nodeId: string; children: T[] }>(tree: T, nodeId: string): T {
  return tree.children.find(child => child.nodeId === nodeId)!;
}

// Every craft at the price of the player's next one, as the golden egg cap counts it.
function libCost(nodeId: string, previousCrafts: number, crafts: number): number {
  const params = getArtifactTierPropsFromId(nodeId).recipe!.crafting_price;
  return crafts * singleCraftCost(params, previousCrafts);
}

describe('computeCanonicalOccurrence', () => {
  it('records the shallowest depth and the parent it was first reached through', () => {
    const { minDepth, canonicalParent } = computeCanonicalOccurrence(lt4, totemDag());
    expect(Object.fromEntries(minDepth)).toEqual({ [lt4]: 0, [lt3]: 1, [lt2]: 1, [lt1]: 2 });
    expect(Object.fromEntries(canonicalParent)).toEqual({ [lt4]: null, [lt3]: lt4, [lt2]: lt4, [lt1]: lt3 });
  });

  it('reaches a node through its first parent when two are at the same depth', () => {
    const { canonicalParent } = computeCanonicalOccurrence(lt4, totemDag());
    expect(canonicalParent.get(lt1)).toBe(lt3);
  });
});

describe('buildRecipeTree', () => {
  it('expands a shared leaf once and marks its second occurrence as a duplicate without children', () => {
    const dag = totemDag();
    const canonical = computeCanonicalOccurrence(lt4, dag);
    const tree = buildRecipeTree(lt4, dag, canonical, nodeId => ({ id: nodeId }))!;

    expect(tree.nodeId).toBe(lt4);
    expect(tree.depth).toBe(0);
    expect(tree.qty).toBe(1);
    expect(tree.isLeaf).toBe(false);
    expect(tree.isDuplicate).toBe(false);
    expect(tree.children).toHaveLength(2);

    const [lt3Node, lt2Node] = tree.children;
    expect(lt3Node.nodeId).toBe(lt3);
    expect(lt3Node.qty).toBe(2);
    expect(lt3Node.isDuplicate).toBe(false);
    expect(lt3Node.children).toHaveLength(1);
    const lt1ViaLt3 = lt3Node.children[0];
    expect(lt1ViaLt3.nodeId).toBe(lt1);
    expect(lt1ViaLt3.depth).toBe(2);
    expect(lt1ViaLt3.isLeaf).toBe(true);
    expect(lt1ViaLt3.isDuplicate).toBe(false);
    expect(lt1ViaLt3.children).toEqual([]);

    expect(lt2Node.nodeId).toBe(lt2);
    expect(lt2Node.qty).toBe(1);
    expect(lt2Node.isDuplicate).toBe(false);
    expect(lt2Node.children).toHaveLength(1);
    const lt1ViaLt2 = lt2Node.children[0];
    expect(lt1ViaLt2.nodeId).toBe(lt1);
    expect(lt1ViaLt2.depth).toBe(2);
    expect(lt1ViaLt2.isDuplicate).toBe(true);
    expect(lt1ViaLt2.children).toEqual([]);
    expect(lt1ViaLt2.metrics).toEqual(lt1ViaLt3.metrics);
  });
});

describe('computeInventoryTree', () => {
  it('builds the tree with zero counts when there is no player inventory', () => {
    const tree = computeInventoryTree(lt4, totemDag(), null)!;
    expect(tree).not.toBeNull();
    expect(tree.metrics).toEqual({ have: 0 });
    expect(tree.children.every(c => c.metrics.have === 0)).toBe(true);
  });

  it('sums the owned counts over all rarities for every node, root included', () => {
    const tree = computeInventoryTree(lt4, totemDag(), totemInventory())!;
    const flat = new Map<string, { depth: number; qty: number; dup: boolean; have: number }>();
    const walk = (n: typeof tree, key: string) => {
      flat.set(key, {
        depth: n.depth,
        qty: n.qty,
        dup: n.isDuplicate,
        have: n.metrics.have,
      });
      for (const c of n.children) walk(c, `${key}>${c.nodeId}`);
    };
    walk(tree, lt4);

    // 4 common + 1 legendary T1 -> 5; 2 rare T2 -> 2; nothing at T3 or T4.
    expect([...flat.keys()]).toEqual([
      lt4,
      `${lt4}>${lt3}`,
      `${lt4}>${lt3}>${lt1}`,
      `${lt4}>${lt2}`,
      `${lt4}>${lt2}>${lt1}`,
    ]);
    expect(flat.get(lt4)).toEqual({ depth: 0, qty: 1, dup: false, have: 0 });
    expect(flat.get(`${lt4}>${lt3}`)).toEqual({ depth: 1, qty: 2, dup: false, have: 0 });
    expect(flat.get(`${lt4}>${lt2}`)).toEqual({ depth: 1, qty: 1, dup: false, have: 2 });
    expect(flat.get(`${lt4}>${lt3}>${lt1}`)).toEqual({ depth: 2, qty: 3, dup: false, have: 5 });
    // lt1 is expanded under lt3, so this one is the duplicate.
    expect(flat.get(`${lt4}>${lt2}>${lt1}`)).toEqual({ depth: 2, qty: 2, dup: true, have: 5 });
  });
});

describe('computeCraftChainTree', () => {
  it('gives owned, dropped, crafted and consumed per node, root included', () => {
    const solution = makeSolution({
      recipeDag: totemDag(),
      // 2 lt4 crafts consume 4 lt3 and 2 lt2, and 4 lt3 crafts consume 12 lt1.
      craftPrimal: new Map([
        [lt4, 2],
        [lt3, 4],
      ]),
      supplyByItem: new Map([
        [lt3, 10],
        [lt2, 1],
        [lt1, 12],
      ]),
      ownedStock: new Map([
        [lt3, 3],
        [lt2, 5],
      ]),
    });
    const tree = computeCraftChainTree(solution, lt4, totemInventory())!;

    expect(tree.nodeId).toBe(lt4);
    expect(tree.depth).toBe(0);
    expect(tree.isDuplicate).toBe(false);
    expect(tree.metrics).toEqual({
      ownedShare: 0,
      droppedShare: 0,
      craftedShare: 2,
      consumedShare: 0,
      goldenEggCost: libCost(lt4, 0, 2),
    });

    const lt3Node = childOf(tree, lt3);
    expect(lt3Node.qty).toBe(2);
    expect(lt3Node.isDuplicate).toBe(false);
    expect(lt3Node.metrics).toEqual({
      ownedShare: 0,
      droppedShare: 7,
      craftedShare: 4,
      consumedShare: 4,
      goldenEggCost: libCost(lt3, 0, 4),
    });

    const lt2Node = childOf(tree, lt2);
    expect(lt2Node.qty).toBe(1);
    expect(lt2Node.isDuplicate).toBe(false);
    // More lt2 is owned than the plan's supply, so the dropped share is clamped to 0. Nothing is crafted, so it costs
    // nothing.
    expect(lt2Node.metrics).toEqual({
      ownedShare: 2,
      droppedShare: 0,
      craftedShare: 0,
      consumedShare: 2,
      goldenEggCost: 0,
    });

    const lt1ViaLt3 = lt3Node.children[0];
    expect(lt1ViaLt3.nodeId).toBe(lt1);
    expect(lt1ViaLt3.isDuplicate).toBe(false);
    expect(lt1ViaLt3.metrics).toEqual({
      ownedShare: 5,
      droppedShare: 12,
      craftedShare: 0,
      consumedShare: 12,
      goldenEggCost: 0,
    });

    const lt1ViaLt2 = lt2Node.children[0];
    expect(lt1ViaLt2.nodeId).toBe(lt1);
    expect(lt1ViaLt2.isDuplicate).toBe(true);
    expect(lt1ViaLt2.children).toEqual([]);
    expect(lt1ViaLt2.metrics).toEqual(lt1ViaLt3.metrics);
  });

  it('splits a shared ingredient between targets in proportion to demand', () => {
    // Demand for lt1: 2*3 = 6 from lt3 and 5*2 = 10 from lt2, 16 in all.
    const solution = makeSolution({
      recipeDag: sharedLeafDag(),
      craftPrimal: new Map([
        [lt3, 2],
        [lt2, 5],
      ]),
      supplyByItem: new Map([[lt1, 16]]),
      perTarget: [targetCrafts(lt3, 2), targetCrafts(lt2, 5)],
    });

    const lt3Tree = computeCraftChainTree(solution, lt3, null)!;
    expect(lt3Tree.metrics.craftedShare).toBe(2);
    const lt1ViaLt3 = childOf(lt3Tree, lt1);
    expect(lt1ViaLt3.metrics.consumedShare).toBeCloseTo(6, 9);
    expect(lt1ViaLt3.metrics.droppedShare).toBeCloseTo(6, 9);

    const lt2Tree = computeCraftChainTree(solution, lt2, null)!;
    expect(lt2Tree.metrics.craftedShare).toBe(5);
    const lt1ViaLt2 = childOf(lt2Tree, lt1);
    expect(lt1ViaLt2.metrics.consumedShare).toBeCloseTo(10, 9);
    expect(lt1ViaLt2.metrics.droppedShare).toBeCloseTo(10, 9);

    // The shares add up to the plan's totals.
    expect(lt1ViaLt3.metrics.consumedShare + lt1ViaLt2.metrics.consumedShare).toBeCloseTo(16, 9);
    expect(lt1ViaLt3.metrics.droppedShare + lt1ViaLt2.metrics.droppedShare).toBeCloseTo(16, 9);
  });

  it('splits owned stock by the same shares', () => {
    // Unsplit, both targets would seem to own all 5 lt1.
    const solution = makeSolution({
      recipeDag: sharedLeafDag(),
      craftPrimal: new Map([
        [lt3, 2],
        [lt2, 5],
      ]),
      perTarget: [targetCrafts(lt3, 2), targetCrafts(lt2, 5)],
    });

    const ownedVia = (target: string) =>
      childOf(computeCraftChainTree(solution, target, totemInventory())!, lt1).metrics.ownedShare;
    const ownedViaLt3 = ownedVia(lt3);
    const ownedViaLt2 = ownedVia(lt2);

    expect(ownedViaLt3).toBeCloseTo(5 * (6 / 16), 9);
    expect(ownedViaLt2).toBeCloseTo(5 * (10 / 16), 9);
    expect(ownedViaLt3 + ownedViaLt2).toBeCloseTo(5, 9);
  });

  it('splits a target that is also an ingredient of another target', () => {
    // lt3 is a target, and lt4 consumes it. Its crafts and their cost are split between the two trees, so that the
    // costs of the trees add up to what the plan spends.
    const dag: RecipeDAG = new Map([
      [lt4, makeNode(lt4, false, [[lt3, 2]])],
      [lt3, makeNode(lt3, false, [[lt1, 3]])],
      [lt1, makeNode(lt1, true)],
    ]);
    // Demand for lt3: 3*2 = 6 from lt4 and 2 for itself, 8 in all.
    const solution = makeSolution({
      recipeDag: dag,
      craftPrimal: new Map([
        [lt4, 3],
        [lt3, 8],
      ]),
      perTarget: [targetCrafts(lt4, 3), targetCrafts(lt3, 2)],
    });

    const lt3ViaLt4 = childOf(computeCraftChainTree(solution, lt4, null)!, lt3);
    const lt3Root = computeCraftChainTree(solution, lt3, null)!;
    expect(lt3ViaLt4.metrics.craftedShare).toBeCloseTo(8 * (6 / 8), 9);
    expect(lt3Root.metrics.craftedShare).toBeCloseTo(8 * (2 / 8), 9);

    expect(lt3ViaLt4.metrics.craftedShare + lt3Root.metrics.craftedShare).toBeCloseTo(8, 9);
    expect(lt3ViaLt4.metrics.goldenEggCost + lt3Root.metrics.goldenEggCost).toBeCloseTo(libCost(lt3, 0, 8), 9);

    // Nothing consumes lt4, so its tree has all of its crafts.
    expect(computeCraftChainTree(solution, lt4, null)!.metrics.craftedShare).toBe(3);
  });

  it('splits evenly when no target demands the ingredient', () => {
    const solution = makeSolution({
      recipeDag: sharedLeafDag(),
      supplyByItem: new Map([[lt1, 8]]),
      perTarget: [targetCrafts(lt3, 0), targetCrafts(lt2, 0)],
    });

    const lt1ViaLt3 = childOf(computeCraftChainTree(solution, lt3, null)!, lt1);
    const lt1ViaLt2 = childOf(computeCraftChainTree(solution, lt2, null)!, lt1);
    expect(lt1ViaLt3.metrics.droppedShare).toBeCloseTo(4, 9);
    expect(lt1ViaLt2.metrics.droppedShare).toBeCloseTo(4, 9);
    expect(lt1ViaLt3.metrics.droppedShare + lt1ViaLt2.metrics.droppedShare).toBeCloseTo(8, 9);
  });

  it('reports owned as 0 without a player inventory', () => {
    const solution = makeSolution({ recipeDag: totemDag() });
    const tree = computeCraftChainTree(solution, lt4, null)!;
    expect(tree.metrics.ownedShare).toBe(0);
    for (const child of tree.children) {
      expect(child.metrics.ownedShare).toBe(0);
    }
  });
});

describe('every builder handles a malformed DAG', () => {
  // lt2 names an ingredient the DAG does not contain.
  const missingChild: RecipeDAG = new Map([
    [
      lt2,
      makeNode(lt2, false, [
        [lt1, 2],
        ['puzzle-cube-1', 1],
      ]),
    ],
    [lt1, makeNode(lt1, true)],
  ]);
  // lt3 and lt2 consume each other.
  const cyclic: RecipeDAG = new Map([
    [
      lt4,
      makeNode(lt4, false, [
        [lt3, 1],
        [lt2, 1],
      ]),
    ],
    [lt3, makeNode(lt3, false, [[lt2, 1]])],
    [lt2, makeNode(lt2, false, [[lt3, 1]])],
  ]);

  // Every builder that returns a tree, behind one signature.
  const builders: [string, (root: string, dag: RecipeDAG) => { children: { nodeId: string }[] } | null][] = [
    ['buildRecipeTree', (root, dag) => buildRecipeTree(root, dag, computeCanonicalOccurrence(root, dag), () => ({}))],
    ['computeInventoryTree', (root, dag) => computeInventoryTree(root, dag, totemInventory())],
    ['computeCraftChainTree', (root, dag) => computeCraftChainTree(makeSolution({ recipeDag: dag }), root, null)],
  ];

  it('computeCanonicalOccurrence ignores a missing child and terminates on a cycle', () => {
    expect(computeCanonicalOccurrence(lt2, missingChild).minDepth.has('puzzle-cube-1')).toBe(false);
    expect(Object.fromEntries(computeCanonicalOccurrence(lt4, cyclic).minDepth)).toEqual({
      [lt4]: 0,
      [lt3]: 1,
      [lt2]: 1,
    });
  });

  for (const [name, build] of builders) {
    it(`${name} returns null for a root outside the DAG`, () => {
      expect(build('puzzle-cube-1', totemDag())).toBeNull();
    });

    it(`${name} skips a child reference missing from the DAG`, () => {
      expect(build(lt2, missingChild)!.children.map(c => c.nodeId)).toEqual([lt1]);
    });

    it(`${name} terminates on a cycle between ingredients`, () => {
      expect(build(lt4, cyclic)!.children.map(c => c.nodeId)).toEqual([lt3, lt2]);
    });
  }
});
