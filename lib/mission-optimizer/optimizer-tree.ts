// Recipe-tree builders for the inventory and craft-chain panels. Only a node's shallowest occurrence is expanded; the
// others are marked as duplicates and have no children.

import type { Inventory } from '../index';
import { getArtifactTierPropsFromId, iconURL } from '../index';
import { craftCostOf } from './optimizer-cost';
import type { OptimizerSolution, RecipeDAG } from './types';

export interface RecipeTreeNode<M> {
  nodeId: string;
  name: string;
  iconUrl: string;
  depth: number;
  qty: number;
  isLeaf: boolean;
  isDuplicate: boolean;
  metrics: M;
  children: RecipeTreeNode<M>[]; // empty for leaves and for duplicates
}

export interface CanonicalOccurrence {
  // The shallowest depth at which each node is reached from the root.
  minDepth: Map<string, number>;
  // The parent it is reached through at that depth; null for the root.
  canonicalParent: Map<string, string | null>;
}

export function computeCanonicalOccurrence(rootId: string, dag: RecipeDAG): CanonicalOccurrence {
  const minDepth = new Map<string, number>();
  const canonicalParent = new Map<string, string | null>();
  const visited = new Set<string>();
  const queue: { nodeId: string; depth: number; parentId: string | null }[] = [
    { nodeId: rootId, depth: 0, parentId: null },
  ];

  while (queue.length > 0) {
    const { nodeId, depth, parentId } = queue.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);

    const node = dag.get(nodeId);
    if (!node) continue; // `buildRecipeTree` skips unresolved children too.

    minDepth.set(nodeId, depth);
    canonicalParent.set(nodeId, parentId);

    for (const child of node.children) {
      queue.push({ nodeId: child.nodeId, depth: depth + 1, parentId: nodeId });
    }
  }

  return { minDepth, canonicalParent };
}

// Finite even on a cyclic recipe: only the occurrence at a node's shallowest depth has children. `expanded` covers a
// recipe that lists one ingredient twice, whose two occurrences are both at that depth under the same parent.
export function buildRecipeTree<M>(
  rootId: string,
  dag: RecipeDAG,
  canonical: CanonicalOccurrence,
  metricsFor: (nodeId: string) => M
): RecipeTreeNode<M> | null {
  if (!dag.has(rootId)) return null;

  const expanded = new Set<string>();

  function build(nodeId: string, depth: number, qty: number, parentId: string | null): RecipeTreeNode<M> {
    const node = dag.get(nodeId)!;
    const props = getArtifactTierPropsFromId(nodeId);
    const isDuplicate =
      depth !== canonical.minDepth.get(nodeId) || parentId !== (canonical.canonicalParent.get(nodeId) ?? null);

    const shouldExpand = !isDuplicate && !expanded.has(nodeId);
    if (shouldExpand) expanded.add(nodeId);

    const children: RecipeTreeNode<M>[] = shouldExpand
      ? node.children
          .filter(child => dag.has(child.nodeId))
          .map(child => build(child.nodeId, depth + 1, child.qty, nodeId))
      : [];

    return {
      nodeId,
      name: props.name,
      iconUrl: iconURL('egginc/' + props.icon_filename, 64),
      depth,
      qty,
      isLeaf: node.isLeaf,
      isDuplicate,
      metrics: metricsFor(nodeId),
      children,
    };
  }

  return build(rootId, 0, 1, null);
}

// Copies of a node the player owns, in every rarity. 0 without an inventory.
function ownedCopies(playerInventory: Inventory | null, nodeId: string): number {
  if (!playerInventory) return 0;
  const props = getArtifactTierPropsFromId(nodeId);
  return playerInventory.getItem({ name: props.afx_id, level: props.afx_level }).have;
}

export function computeInventoryTree(
  rootId: string,
  dag: RecipeDAG,
  playerInventory: Inventory | null
): RecipeTreeNode<{ have: number }> | null {
  const canonical = computeCanonicalOccurrence(rootId, dag);
  return buildRecipeTree(rootId, dag, canonical, nodeId => ({ have: ownedCopies(playerInventory, nodeId) }));
}

export interface CraftChainMetrics {
  ownedShare: number;
  droppedShare: number;
  craftedShare: number;
  consumedShare: number;
  goldenEggCost: number; // of this node's `craftedShare`; 0 for leaves
}

// Units of each descendant consumed per craft of `nodeId`, summed over every recipe path. `nodeId` itself has no entry.
function recursiveConsumption(
  dag: RecipeDAG,
  nodeId: string,
  memo: Map<string, Map<string, number>>
): Map<string, number> {
  const cached = memo.get(nodeId);
  if (cached) return cached;
  const out = new Map<string, number>();
  memo.set(nodeId, out);
  const node = dag.get(nodeId);
  if (node && !node.isLeaf) {
    for (const child of node.children) {
      out.set(child.nodeId, (out.get(child.nodeId) ?? 0) + child.qty);
      for (const [x, m] of recursiveConsumption(dag, child.nodeId, memo)) {
        out.set(x, (out.get(x) ?? 0) + child.qty * m);
      }
    }
  }
  return out;
}

// One target's craft-chain breakdown. The solution pools crafts and supply over all targets, so every metric is scaled
// to this target's share of the demand for its node. The root is scaled too, because a selected target can be an
// ingredient of another. See OPTIMIZER.md, "Per-target display attribution".
export function computeCraftChainTree(
  solution: OptimizerSolution,
  rootId: string,
  playerInventory: Inventory | null
): RecipeTreeNode<CraftChainMetrics> | null {
  const dag = solution.recipeDag;
  if (!dag.has(rootId)) return null;

  const consumed = new Map<string, number>();
  for (const [nodeId, node] of dag) {
    if (node.isLeaf) continue;
    const crafted = solution.craftPrimal.get(nodeId) ?? 0;
    if (crafted <= 0) continue;
    for (const child of node.children) {
      consumed.set(child.nodeId, (consumed.get(child.nodeId) ?? 0) + crafted * child.qty);
    }
  }

  const consumptionMemo = new Map<string, Map<string, number>>();
  // What a target's chain consumes of a node, plus the target's own crafts when the node is the target. Without that
  // second part, a target that is an ingredient of another would have its pool counted whole in its own tree and again
  // in the other's, and the subtotals would add up to more than the plan's cost.
  const demandOf = (targetId: string, nodeId: string): number => {
    const targetCrafts = solution.perTarget.find(t => t.nodeId === targetId)?.expectedCrafts ?? 0;
    const chain = recursiveConsumption(dag, targetId, consumptionMemo).get(nodeId) ?? 0;
    return targetCrafts * (chain + (nodeId === targetId ? 1 : 0));
  };
  const totalDemand = new Map<string, number>();
  for (const target of solution.perTarget) {
    const demanded = new Set(recursiveConsumption(dag, target.nodeId, consumptionMemo).keys());
    demanded.add(target.nodeId);
    for (const x of demanded) {
      totalDemand.set(x, (totalDemand.get(x) ?? 0) + demandOf(target.nodeId, x));
    }
  }
  // When nothing demands a node, the root keeps its whole pool and any other node is split evenly over the targets.
  const evenShare = solution.perTarget.length > 0 ? 1 / solution.perTarget.length : 1;
  const shareOf = (nodeId: string): number => {
    const denom = totalDemand.get(nodeId) ?? 0;
    if (denom <= 0) return nodeId === rootId ? 1 : evenShare;
    return demandOf(rootId, nodeId) / denom;
  };

  const canonical = computeCanonicalOccurrence(rootId, dag);
  const metricsFor = (nodeId: string): CraftChainMetrics => {
    const share = shareOf(nodeId);
    const dropped = Math.max(0, (solution.supplyByItem.get(nodeId) ?? 0) - (solution.ownedStock.get(nodeId) ?? 0));
    const pooledCrafts = solution.craftPrimal.get(nodeId) ?? 0;
    return {
      ownedShare: ownedCopies(playerInventory, nodeId) * share,
      droppedShare: dropped * share,
      craftedShare: pooledCrafts * share,
      consumedShare: (consumed.get(nodeId) ?? 0) * share,
      goldenEggCost: craftCostOf(nodeId, pooledCrafts, playerInventory) * share,
    };
  };

  return buildRecipeTree(rootId, dag, canonical, metricsFor);
}
