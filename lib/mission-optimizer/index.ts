// The mission optimizer's main-thread surface, shared by the artifact explorer and the ascension planner. This barrel
// pulls in the loot dataset (`./loot`), so import it lazily where the optimizer is optional. It must not import
// `./optimizer-core`, which would put the solver in the main bundle. See OPTIMIZER.md.

export * from './missions';
export * from './loot';
export * from './optimizer-views';
export * from './optimizer-tree';
export * from './optimizer-cost';

import type { DAGNode, LaunchSolution, OptimizerSolution, DropRow, RecipeDAG } from './types';
import { generateRecipeDag } from './problem-inputs';
import { legendaryDataIsSparse } from './loot';
import { computeMissionLegendaryRows, type TargetView } from './optimizer-views';
import { computeCraftChainTree } from './optimizer-tree';
import { computePlanCraftingCost, previousCraftsOf, type PlanCost } from './optimizer-cost';
import { ei, getArtifactTierPropsFromId, getCraftingInfoFromLevel, iconURL, Inventory, InventoryItem } from '../index';

// `previousCraftsOverride` applies to every target. Without it, each target uses its own crafted count from the save.
export function buildRecipeDag(
  desiredArtifactNodeIds: string[],
  playerLevel: number,
  playerInventory?: Inventory | null,
  previousCraftsOverride?: number
): Map<string, DAGNode> {
  const recipeDag = new Map<string, DAGNode>();

  for (const nodeId of desiredArtifactNodeIds) {
    generateRecipeDag(nodeId, recipeDag);

    // `craftChance` throws for a tier that has no legendary, which an old link can still name. Such a target keeps the
    // craft probability of 0 that `generateRecipeDag` gives every node.
    const props = getArtifactTierPropsFromId(nodeId);
    const hasLegendary = (props.effects ?? []).some(e => e.afx_rarity === ei.ArtifactSpec.Rarity.LEGENDARY);
    if (!hasLegendary) continue;

    const craftChancePercent = new InventoryItem(props.afx_id, props.afx_level).craftChance(
      getCraftingInfoFromLevel(playerLevel).rarityMult,
      ei.ArtifactSpec.Rarity.LEGENDARY,
      previousCraftsOverride ?? previousCraftsOf(playerInventory, nodeId)
    );
    recipeDag.get(nodeId)!.legendaryCraftProbability = craftChancePercent / 100;
  }

  return recipeDag;
}

// The copies the player can feed a recipe, by node. Every rarity counts, because each can be demoted to common; an
// owned legendary is not credited as one. See OPTIMIZER.md.
export function computeOwnedStock(
  playerInventory: Inventory | null | undefined,
  desiredArtifactNodeIds: string[],
  recipeDag: Map<string, DAGNode>
) {
  const ownedStock = new Map<string, number>();
  if (!playerInventory) return ownedStock;

  // Copies of a target no recipe consumes can never be spent, so they are left out. "Consumed" must mean here what it
  // means in `solver/model.ts`, which gives only consumed nodes a conservation row.
  const consumed = new Set<string>();
  for (const node of recipeDag.values()) {
    if (node.isLeaf) continue;
    for (const child of node.children) consumed.add(child.nodeId);
  }
  const unconsumedTargets = new Set(desiredArtifactNodeIds.filter(id => !consumed.has(id)));

  for (const nodeId of recipeDag.keys()) {
    if (unconsumedTargets.has(nodeId)) continue;
    const props = getArtifactTierPropsFromId(nodeId);
    const { have } = playerInventory.getItem({ name: props.afx_id, level: props.afx_level });
    if (have > 0) ownedStock.set(nodeId, have);
  }
  return ownedStock;
}

// Items expected in smaller numbers than this are left off the card.
const MIN_LISTED_DROPS = 0.05;

function computeExpectedDrops(solution: OptimizerSolution, dag: Map<string, DAGNode>): DropRow[] {
  const totals = new Map<string, number>();

  for (const choice of solution.choiceHistory) {
    for (const [item, rate] of choice.supplyVector) {
      totals.set(item, (totals.get(item) ?? 0) + rate * choice.numShipsLaunched);
    }
  }

  const rows: DropRow[] = [];
  for (const [itemId, expected] of totals) {
    if (expected < MIN_LISTED_DROPS) continue;
    const props = getArtifactTierPropsFromId(itemId);
    rows.push({
      itemId,
      name: props.name,
      iconUrl: iconURL('egginc/' + props.icon_filename, 64),
      expected,
      relevant: dag.has(itemId),
    });
  }
  rows.sort((a, b) => {
    if (a.relevant !== b.relevant) return a.relevant ? -1 : 1;
    return b.expected - a.expected;
  });
  return rows;
}

function computeFuelByEgg(solution: OptimizerSolution): Map<ei.Egg, number> {
  const totals = new Map<ei.Egg, number>();

  for (const choice of solution.choiceHistory) {
    for (const [egg, rate] of choice.actualFuelByEgg) {
      totals.set(egg, (totals.get(egg) ?? 0) + rate * choice.numShipsLaunched);
    }
  }

  return totals;
}

// Fills in the presentation fields on the main thread, once the worker has returned: `choiceHistory` sorted by ship,
// and the expected drops, whose names and icons the worker does not look up.
export function finalizeSolutions(solutions: OptimizerSolution[], dag: RecipeDAG): OptimizerSolution[] {
  for (const solution of solutions) {
    // Summed before the sort, so the totals add up in the order `optimizer-core.ts` used and match its own to the bit.
    solution.fuelByEgg = computeFuelByEgg(solution);
    // Slot launches name their `choiceHistory` entry by index, so the indices are remapped with the sort.
    const order = solution.choiceHistory
      .map((choice: LaunchSolution, index) => ({ choice, index }))
      .sort((a, b) => a.choice.ship.shipType - b.choice.ship.shipType);
    const moved = new Map(order.map(({ index }, to) => [index, to]));
    solution.choiceHistory = order.map(({ choice }) => choice);
    for (const slot of solution.slots ?? []) {
      slot.launches = slot.launches.map(launch => ({ ...launch, choice: moved.get(launch.choice)! }));
    }
    solution.expectedDrops = computeExpectedDrops(solution, dag);
  }
  return solutions;
}

export interface SolutionView {
  targets: TargetView[];
  planCost: PlanCost;
}

// What the solution card shows, one row per target the solution was solved for. The live selection can change between a
// solve and its answer, so the targets come from `perTarget`, and `inventory` must be the one the solve used.
export function solutionView(solution: OptimizerSolution, inventory: Inventory | null): SolutionView {
  const targets = solution.perTarget.map(perTarget => {
    const { nodeId, dropProbability: p } = perTarget;
    const props = getArtifactTierPropsFromId(nodeId);
    return {
      nodeId,
      name: props.name,
      iconUrl: iconURL('egginc/' + props.icon_filename, 64),
      perTarget,
      pCraft: solution.recipeDag.get(nodeId)?.legendaryCraftProbability ?? 0,
      // Expected legendary drops, from P(drop) = 1 - e^(-lambda).
      lambda: p > 0 && p < 1 ? -Math.log(1 - p) : 0,
      craftChainTree: computeCraftChainTree(solution, nodeId, inventory),
      missionLegendarySources: computeMissionLegendaryRows(solution, nodeId),
      dropDataIsSparse: legendaryDataIsSparse(nodeId),
    };
  });
  return { targets, planCost: computePlanCraftingCost(solution, inventory) };
}

export type {
  CapacityVariant,
  CraftBudget,
  OptimizerSolution,
  LaunchOption,
  LaunchSolution,
  DropRow,
  DAGNode,
  DAGChildRef,
  RecipeDAG,
  SlotLaunch,
  SlotSummary,
} from './types';
