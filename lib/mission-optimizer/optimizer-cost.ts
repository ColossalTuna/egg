// Golden egg pricing of a plan's crafts. See OPTIMIZER.md, "Golden egg cost".

import type { CraftingPriceParams, Inventory } from '../index';
import { getArtifactTierPropsFromId, singleCraftCost } from '../index';
import type { CraftChainMetrics, RecipeTreeNode } from './optimizer-tree';
import type { OptimizerSolution, RecipeDAG } from './types';

export function craftingPriceParamsOf(nodeId: string): CraftingPriceParams | null {
  return getArtifactTierPropsFromId(nodeId).recipe?.crafting_price ?? null;
}

export function previousCraftsOf(playerInventory: Inventory | null | undefined, nodeId: string): number {
  if (!playerInventory) return 0;
  const props = getArtifactTierPropsFromId(nodeId);
  return playerInventory.getItem({ name: props.afx_id, level: props.afx_level }).crafted;
}

// Charges every craft at the price of the player's next one. The craft budget is held at the same price
// (`computeCraftUnitPrices`), so the card reports the cost the plan was chosen under. Craft counts can be fractional.
export function linearCraftCost(params: CraftingPriceParams, previousCrafts: number, crafts: number): number {
  if (!Number.isFinite(crafts) || crafts <= 0) return 0;
  return crafts * singleCraftCost(params, previousCrafts);
}

export function craftCostOf(nodeId: string, crafts: number, playerInventory: Inventory | null | undefined): number {
  const params = craftingPriceParamsOf(nodeId);
  if (!params) return 0;
  return linearCraftCost(params, previousCraftsOf(playerInventory, nodeId), crafts);
}

// Per-craft prices for the golden egg budget row, which has to be linear. In the game each craft of an item costs no
// more than the one before, so charging them all at the next craft's price overstates the bill, by at most a factor of
// the item's base/low price ratio. A plan within the budget is therefore always affordable, and some affordable plans
// are rejected.
export function computeCraftUnitPrices(
  recipeDag: RecipeDAG,
  playerInventory: Inventory | null | undefined
): Map<string, number> {
  const prices = new Map<string, number>();
  for (const [nodeId, node] of recipeDag) {
    if (node.isLeaf) continue;
    const params = craftingPriceParamsOf(nodeId);
    if (!params) continue;
    prices.set(nodeId, linearCraftCost(params, previousCraftsOf(playerInventory, nodeId), 1));
  }
  return prices;
}

// Counts each node once: it can occur several times in the tree, every time with the same metrics.
export function craftChainCost(tree: RecipeTreeNode<CraftChainMetrics> | null): number {
  const seen = new Set<string>();
  let total = 0;
  const walk = (node: RecipeTreeNode<CraftChainMetrics>) => {
    if (!seen.has(node.nodeId)) total += node.metrics.goldenEggCost;
    seen.add(node.nodeId);
    node.children.forEach(walk);
  };
  if (tree) walk(tree);
  return total;
}

export interface PlanCost {
  total: number;
  byNode: Map<string, number>;
}

// The cost of every craft in the plan, each shared ingredient's crafts counted once.
export function computePlanCraftingCost(
  solution: OptimizerSolution,
  playerInventory: Inventory | null | undefined
): PlanCost {
  const byNode = new Map<string, number>();
  let total = 0;
  for (const [nodeId, crafts] of solution.craftPrimal) {
    const cost = craftCostOf(nodeId, crafts, playerInventory);
    if (cost <= 0) continue;
    byNode.set(nodeId, cost);
    total += cost;
  }
  return { total, byNode };
}
