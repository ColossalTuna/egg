// Shared fixtures for the optimizer specs, and `optimize`, which runs the whole pipeline in process. `optimize` is not
// exported from `index.ts` because that would pull the solver and its Emscripten glue into the main chunk.

import { ei, Inventory, MissionType, type ShipsConfig } from 'lib';
import type {
  DAGNode,
  LaunchOption,
  LaunchSolution,
  OptimizerSolution,
  RecipeDAG,
  TargetProbability,
} from 'lib/mission-optimizer/types';
import { finalizeSolutions } from '@/lib';
import { optimizeFull, type OptimizeArgs } from 'lib/mission-optimizer/optimizer-core';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { sleepCapacity } from 'lib/mission-optimizer/sleep';
import { STEERING_PRECISION, evaluateCounts } from 'lib/mission-optimizer/solver/evaluator';
import { layOutPlan } from 'lib/mission-optimizer/solver/layout';
import { buildOaMilp, effectiveQs, layoutOf, nCol, scaleLps } from 'lib/mission-optimizer/solver/milp';
import { buildModel, type Model } from 'lib/mission-optimizer/solver/model';
import { DEFAULT_TUNING } from 'lib/mission-optimizer/solver/solve';
import {
  DAY_SECONDS,
  type MilpModel,
  type MilpSolve,
  type PlanProblem,
  type PlanResult,
} from 'lib/mission-optimizer/solver/types';
import type { slotFault } from 'lib/mission-optimizer/solver/verify';

export function makeNode(id: string, isLeaf: boolean, children: [string, number][] = [], pCraft = 0): DAGNode {
  return {
    id,
    isLeaf,
    children: children.map(([nodeId, qty]) => ({ nodeId, qty })),
    legendaryCraftProbability: pCraft,
  };
}

// Real ids, because base yields, craft prices and tree icons are looked up through `getArtifactTierPropsFromId`.
export const lt1 = 'lunar-totem-1';
export const lt2 = 'lunar-totem-2';
export const lt3 = 'lunar-totem-3';
export const lt4 = 'lunar-totem-4';

// lt4 = 2x lt3 + 1x lt2, lt3 = 3x lt1, lt2 = 2x lt1; lt1 only drops. Both intermediates share the lt1 leaf.
export function totemDag(): RecipeDAG {
  return new Map([
    [
      lt4,
      makeNode(lt4, false, [
        [lt3, 2],
        [lt2, 1],
      ]),
    ],
    [lt3, makeNode(lt3, false, [[lt1, 3]])],
    [lt2, makeNode(lt2, false, [[lt1, 2]])],
    [lt1, makeNode(lt1, true)],
  ]);
}

// Craftable root 'A' needing one leaf ingredient 'B'. With pCraft > 0 every B dropped raises the score, so the
// optimizer has a reason to launch.
export function craftDag(pCraft = 0.1): RecipeDAG {
  return new Map([
    ['A', makeNode('A', false, [['B', 1]], pCraft)],
    ['B', makeNode('B', true)],
  ]);
}

// The optimizer core never reads the ship, so every fixture option flies the same one.
const fixtureShip = new MissionType(ei.MissionInfo.Spaceship.CHICKEN_ONE, ei.MissionInfo.DurationType.SHORT);

let seq = 0;

export function makeOpt(
  actualFuel: number,
  actualTime: number,
  yieldEntries: [string, number][],
  legendaryEntries: [string, number][] = [],
  targetAfxId: ei.ArtifactSpec.Name = ei.ArtifactSpec.Name.UNKNOWN
): LaunchOption {
  return {
    id: `opt-${seq++}`,
    ship: fixtureShip,
    target: null,
    targetAfxId,
    actualFuel,
    fuelByEgg: new Map(),
    actualTime,
    rawTime: actualTime,
    // Free, so a fixture menu fits any gem budget. Specs about the budget set their own cost.
    cost: 0,
    supplyVector: new Map(yieldEntries),
    yieldVector: new Map(yieldEntries),
    legendaryYieldVector: new Map(legendaryEntries),
  };
}

export interface OptimizeOverrides extends Partial<Omit<OptimizeArgs, 'options' | 'recipeDag' | 'ownedStock'>> {
  launchPeriodSeconds?: number;
}

// A run as the specs state it.
interface OptimizerConfig {
  desiredArtifactNodeIds: string[];
  includeNotEnoughData: boolean;
  fuelTankCapacity: number;
  timeBudgetSeconds: number;
}

// The standard end-to-end run: one 4-star puzzle cube, a tank and a time budget both large enough not to bind, and no
// low-observation loot.
export const CUBE_RUN: OptimizerConfig = {
  desiredArtifactNodeIds: ['puzzle-cube-4'],
  includeNotEnoughData: false,
  fuelTankCapacity: 2_000_000_000,
  timeBudgetSeconds: 3 * 24 * 3600,
};

// A problem over `craftDag(0.1)`: target 'A', three slots, nothing owned. The budgets have no default because what
// binds is what most specs are about.
export function craftProblem(
  options: readonly LaunchOption[],
  over: Pick<PlanProblem, 'fuelCapacity' | 'timeCapacityPerSlot'> & Partial<PlanProblem>
): PlanProblem {
  return {
    options,
    dag: craftDag(0.1),
    targets: ['A'],
    slots: 3,
    ownedStock: new Map<string, number>(),
    ...over,
  };
}

// The same problem as arguments to `optimizeFull`, which always plans three slots.
export function craftArgs(
  options: LaunchOption[],
  over: Pick<OptimizeArgs, 'fuelCapacity' | 'timeCapacityPerSlot'> & Partial<OptimizeArgs>
): OptimizeArgs {
  return {
    options,
    recipeDag: craftDag(0.1),
    desiredArtifactNodeIds: ['A'],
    ownedStock: new Map<string, number>(),
    ...over,
  };
}

export const HOUR = 3600;
// The day of every sleep fixture: 16 waking hours, then 8 asleep.
export const SLEEP = 8 * HOUR;
export const WAKING = DAY_SECONDS - SLEEP;

// An option already split by sleep: `hours` waking hours and `nights` nights.
export function sleepOpt(hours: number, nights = 0, yieldB = 1, fuel = 1): LaunchOption {
  return { ...makeOpt(fuel, hours * HOUR, [['B', yieldB]]), nights };
}

// `craftProblem` with a sleep window, stated as the app states it: `horizon` is wall-clock seconds, and the waking
// seconds and nights follow from it. The menu is used as given, so it has to be split by sleep already.
export function sleepProblem(
  options: readonly LaunchOption[],
  horizon: number,
  over: Partial<PlanProblem> = {},
  wakeOffset = 0
): PlanProblem {
  const { wakingSecondsPerSlot, nightsPerSlot } = sleepCapacity(horizon, SLEEP, wakeOffset);
  return craftProblem(options, {
    fuelCapacity: 1e6,
    timeCapacityPerSlot: wakingSecondsPerSlot,
    nightsPerSlot,
    sleep: {
      sleepSeconds: SLEEP,
      horizonSeconds: horizon,
      ...(wakeOffset > 0 && { wakeOffsetSeconds: wakeOffset }),
    },
    ...over,
  });
}

// Worst-case gap between g and its tangent envelope on a `logGrid`, in nats.
export function envelopeErrorNats(floor: number, count: number): number {
  const decadesPerCut = Math.abs(Math.log10(floor)) / (count - 1);
  return (decadesPerCut * Math.LN10) ** 2 / 8;
}

// What a one-target problem sends to HiGHS: the main MILP at theta = 1, and the target's scale LP.
export function matricesOf(problem: PlanProblem, sigmaGrid = DEFAULT_TUNING.sigmaGrid) {
  const model = buildModel(problem);
  const qs = effectiveQs(model);
  return {
    model,
    layout: layoutOf(model, 'oa'),
    milp: buildOaMilp(model, qs, [1], sigmaGrid),
    scale: scaleLps(model, qs)(0),
  };
}

// One row of the main MILP by name, for the rows written over the per-slot launch columns only: its upper bound, and
// each entry as the duration class of its column and the coefficient. Assumes three slots.
export function classRow(milp: MilpModel, name: string) {
  const r = milp.rowNames.indexOf(name);
  if (r < 0) throw new Error(`the MILP has no row ${name}`);
  const end = r + 1 < milp.rowCount ? milp.offsets[r + 1] : milp.indices.length;
  const entries: { durationClass: number; value: number }[] = [];
  for (let i = milp.offsets[r]; i < end; i++) {
    // `nCol` numbers the columns by class, then slot.
    entries.push({ durationClass: Math.floor(milp.indices[i] / 3), value: milp.values[i] });
  }
  return { entries, upper: milp.rowUpper[r] };
}

// Per group of `model`, how many launches `allocation` gives it. The solver reports a group's launches on its first
// member.
export function groupCounts(model: Model, allocation: readonly number[]): number[] {
  return model.groups.map(grp => allocation[grp.members[0]]);
}

export function steeringLogJoint(model: Model, counts: readonly number[]): number {
  return evaluateCounts(model, counts, STEERING_PRECISION).logJoint;
}

// Runs `layOutPlan` as if the MILP had put `perSlot[i]` launches of option `i` in every slot. `judge` decides which
// launches are trimmed or demoted; by default it is the solver's own.
export function layOutSlots(
  problem: PlanProblem,
  perSlot: readonly number[],
  solve: MilpSolve,
  { judge, verify }: { judge?: (counts: readonly number[]) => number; verify?: typeof slotFault } = {}
) {
  const model = buildModel(problem);
  const layout = layoutOf(model, 'oa');
  const columns = new Float64Array(layout.columnCount);
  const counts = model.groups.map((grp, g) => {
    const launches = perSlot[grp.members[0]];
    for (let k = 0; k < model.slots; k++) columns[nCol(layout, layout.classOf[g], k)] += launches;
    return launches * model.slots;
  });
  const laid = layOutPlan({
    model,
    layout,
    columnValues: columns,
    counts,
    options: problem.options,
    solve,
    judge: judge ?? (c => steeringLogJoint(model, c)),
    verify,
  });
  const allocation = new Array<number>(problem.options.length).fill(0);
  model.groups.forEach((grp, g) => (allocation[grp.members[0]] = laid.counts[g]));
  return { model, laid, allocation };
}

// Per option, how many times the plan's calendar flies it.
export function flownPerOption(result: PlanResult): number[] {
  const flown = new Array<number>(result.allocation.length).fill(0);
  for (const launch of result.calendar!.flat()) flown[launch.option]++;
  return flown;
}

// A repeatable random source on [0, 1), for specs that compare two implementations on random cases.
export function seededRandom(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

export async function optimize(
  config: OptimizerConfig,
  playerConfig: ShipsConfig,
  dag: RecipeDAG,
  ownedStock: Map<string, number>,
  { launchPeriodSeconds = 0, ...over }: OptimizeOverrides = {}
): Promise<OptimizerSolution> {
  const { desiredArtifactNodeIds, fuelTankCapacity, timeBudgetSeconds } = config;
  const solution = await optimizeFull({
    options: enumerateLaunchOptions(playerConfig, dag, launchPeriodSeconds),
    recipeDag: dag,
    desiredArtifactNodeIds,
    fuelCapacity: fuelTankCapacity,
    timeCapacityPerSlot: timeBudgetSeconds,
    ownedStock,
    ...over,
  });
  return finalizeSolutions([solution], dag)[0];
}

export function makeSolution(overrides: Partial<OptimizerSolution>): OptimizerSolution {
  return {
    bestProbability: 0,
    craftProbability: 0,
    dropProbability: 0,
    expectedCrafts: 0,
    fuelUsed: 0,
    fuelByEgg: new Map(),
    timeUnitsUsed: 0,
    runningTimeSeconds: 0,
    choiceHistory: [],
    expectedDrops: [],
    supplyByItem: new Map(),
    ownedStock: new Map(),
    recipeDag: new Map(),
    craftPrimal: new Map(),
    perTarget: [],
    jointProbability: 0,
    ...overrides,
  };
}

// One `choiceHistory` entry: a free, instant launch that drops nothing, before `overrides`.
export function makeChoice(overrides: Partial<LaunchSolution>): LaunchSolution {
  return {
    ship: fixtureShip,
    actualFuel: 0,
    actualFuelByEgg: new Map(),
    actualTime: 0,
    target: '',
    targetAfxId: ei.ArtifactSpec.Name.UNKNOWN,
    numShipsLaunched: 1,
    supplyVector: new Map(),
    legendarySupplyVector: new Map(),
    ...overrides,
  };
}

export const isOvernight = (choice: LaunchSolution) => (choice.nights ?? 0) > 0;

// Ships launched by the `choiceHistory` entries that `pick` accepts.
export function shipsLaunched(plan: OptimizerSolution, pick: (choice: LaunchSolution) => boolean): number {
  return plan.choiceHistory.filter(pick).reduce((total, choice) => total + choice.numShipsLaunched, 0);
}

// A `perTarget` entry for the specs that read only how much of the target is crafted.
export function targetCrafts(nodeId: string, expectedCrafts: number): TargetProbability {
  return { nodeId, expectedCrafts, bestProbability: 0, craftProbability: 0, dropProbability: 0 };
}

// 4 common and 1 legendary T1 totems, 2 rare T2 totems, and whatever else is passed.
export function totemInventory(...extra: ei.IArtifactInventoryItem[]): Inventory {
  const { INFERIOR, LESSER } = ei.ArtifactSpec.Level;
  const { COMMON, RARE, LEGENDARY } = ei.ArtifactSpec.Rarity;
  const totems = (level: ei.ArtifactSpec.Level, rarity: ei.ArtifactSpec.Rarity, quantity: number) => ({
    artifact: { spec: { name: ei.ArtifactSpec.Name.LUNAR_TOTEM, level, rarity } },
    quantity,
  });
  return new Inventory({
    inventoryItems: [totems(INFERIOR, COMMON, 4), totems(INFERIOR, LEGENDARY, 1), totems(LESSER, RARE, 2), ...extra],
  });
}
