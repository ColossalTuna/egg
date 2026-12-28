// Builds the problem a candidate is handed, runs the candidate, and scores the allocation it returns. Every invariant
// but C2 and C3 compares figures the harness computed, never ones the candidate reported.

import { getArtifactTierPropsFromId, singleCraftCost } from 'lib';
import { buildRecipeDag } from '@/lib';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { EFFORT_LAUNCH_PERIOD_SECONDS, type EffortLevel } from 'lib/mission-optimizer/effort';
import type { CraftBudget, LaunchOption, RecipeDAG } from 'lib/mission-optimizer/types';
import { evaluateAllocationJoint, type OracleInstance, type OracleJointEvaluation } from '../oracle/evaluate';
import { NUM_SLOTS, type PlanProblem, type PlanResult, type Planner } from './contract';
import type { CalendarDay } from './calendar';
import type { ArenaInstance } from './instances';
import { capacityVariants, isDoubled } from './capacity';
import { packFeasible, packFeasibleBudgets, type PackVerdict } from './pack-feasibility';
import { sleepCapacity, sleepVariants, startVariants, wakeOffsetOf } from './sleep';

// Relative slack on the fuel budget. Both sides are float sums, so a plan exactly on the cap can read a few ulps over.
const BUDGET_TOL = 1e-9;
// Absolute slack on top of it, for a plan of a few cheap missions.
const FUEL_ABS_TOL = 1e-6;

// Shared by `feasible` and C1, which have to agree exactly: C1 must not fail a plan the improvement search calls legal.
export function fuelWithinCapacity(fuel: number, capacity: number): boolean {
  return fuel <= capacity * (1 + BUDGET_TOL) + FUEL_ABS_TOL;
}

// Per-craft golden egg prices, from the game's price curve. Not taken from `optimizer-cost.ts`: a shared helper would
// hide a pricing error from the judge.
export function craftUnitPrices(dag: RecipeDAG, previousCrafts = 0): Map<string, number> {
  const prices = new Map<string, number>();
  for (const [nodeId, node] of dag) {
    if (node.isLeaf) continue;
    const params = getArtifactTierPropsFromId(nodeId).recipe?.crafting_price;
    if (!params) continue;
    prices.set(nodeId, singleCraftCost(params, previousCrafts));
  }
  return prices;
}

// Replaces fields of the instance, in the instance's units.
export interface SolveOverrides {
  config?: ArenaInstance['config'];
  targets?: string[];
  fuelCapacity?: number;
  timeCapacityPerSlot?: number;
  craftBudget?: CraftBudget;
  effort?: EffortLevel;
  craftingLevel?: number;
  previousCrafts?: number;
  ownedStock?: Map<string, number>;
  // With sleep, `timeCapacityPerSlot` is still the horizon here; `buildProblem` derives waking seconds and nights.
  sleepSeconds?: number;
  eventWindowSeconds?: number;
  wakeOffsetSeconds?: number;
  // Applied to the menu, variants included, before the candidate sees it.
  transformOptions?: (options: LaunchOption[]) => LaunchOption[];
  // Runs the planner again and neither reads nor fills the plan cache. Not part of the problem.
  fresh?: boolean;
}

// What C1 verifies a calendar against. Built from the instance, because a candidate could have altered the problem it
// was handed.
function dayOf(inst: ArenaInstance, over: SolveOverrides): CalendarDay {
  const sleepSeconds = over.sleepSeconds ?? inst.sleepSeconds;
  const eventWindowSeconds = over.eventWindowSeconds ?? inst.eventWindowSeconds;
  const wake = wakeOf(inst, over);
  return {
    sleepSeconds: sleepSeconds > 0 ? sleepSeconds : 0,
    horizonSeconds: over.timeCapacityPerSlot ?? inst.timeCapacityPerSlot,
    slots: NUM_SLOTS,
    eventWindowSeconds: eventWindowSeconds > 0 ? eventWindowSeconds : 0,
    ...(wake > 0 && { wakeOffsetSeconds: wake }),
    ...(inst.fuelingRate !== undefined && { fuelingRate: inst.fuelingRate }),
  };
}

function wakeOf(inst: ArenaInstance, over: SolveOverrides): number {
  return wakeOffsetOf(over.wakeOffsetSeconds ?? inst.wakeOffsetSeconds ?? 0, over.sleepSeconds ?? inst.sleepSeconds);
}

function buildProblem(inst: ArenaInstance, over: SolveOverrides = {}): PlanProblem {
  const targets = over.targets ?? inst.targets;
  const config = over.config ?? inst.config;
  const effort = over.effort ?? inst.effort;

  const dag = buildRecipeDag(
    targets,
    over.craftingLevel ?? inst.craftingLevel,
    null,
    over.previousCrafts ?? inst.previousCrafts
  );
  const sleep = over.sleepSeconds ?? inst.sleepSeconds;
  const horizon = over.timeCapacityPerSlot ?? inst.timeCapacityPerSlot;
  const window = over.eventWindowSeconds ?? inst.eventWindowSeconds;
  // Split for sleep, then for capacity, then perturbed: a doubled launch keeps its nights and its T+0 charge, a shuffle
  // moves the variants and a duplicate copies one of them.
  const menu = enumerateLaunchOptions(config, dag, EFFORT_LAUNCH_PERIOD_SECONDS[effort]);
  const wake = wakeOf(inst, over);
  let options = [
    ...capacityVariants([...sleepVariants(menu, sleep), ...startVariants(menu, sleep, wake, horizon)], window),
  ];
  if (over.transformOptions) options = over.transformOptions(options);
  const capacity = sleep > 0 ? sleepCapacity(horizon, sleep, wake) : null;

  return {
    options,
    dag,
    // Copied, so that a candidate that sorts it in place does not change the instance for every later check.
    targets: [...targets],
    fuelCapacity: over.fuelCapacity ?? inst.fuelCapacity,
    timeCapacityPerSlot: capacity ? capacity.wakingSecondsPerSlot : horizon,
    ...(capacity ? { nightsPerSlot: capacity.nightsPerSlot } : {}),
    ...(capacity
      ? { sleep: { sleepSeconds: sleep, horizonSeconds: horizon, ...(wake > 0 ? { wakeOffsetSeconds: wake } : {}) } }
      : {}),
    ...(window > 0 ? { eventWindowSeconds: window } : {}),
    ...(inst.fuelingRate !== undefined ? { fuelingRate: inst.fuelingRate } : {}),
    slots: NUM_SLOTS,
    ownedStock: over.ownedStock ?? new Map<string, number>(),
    craftBudget: over.craftBudget,
  };
}

// A planner is a pure function of `PlanProblem`, so serving a repeated problem from a cache changes nothing but time.
const PLAN_CACHE_MAX = 128;
interface PlanCacheEntry {
  result: PlanResult;
  // Replayed on a hit, so that the scorecard's latency is the planner's and not the cache's.
  elapsedMs: number;
}
// One cache per planner, or the second candidate of a sweep would be served the first one's plans.
const planCaches = new WeakMap<Planner, Map<string, PlanCacheEntry>>();

function cacheFor(planner: Planner): Map<string, PlanCacheEntry> {
  const existing = planCaches.get(planner);
  if (existing) return existing;
  const created = new Map<string, PlanCacheEntry>();
  planCaches.set(planner, created);
  return created;
}

function sortedEntries(map: ReadonlyMap<string, number>): string {
  return [...map]
    .filter(([, v]) => v !== 0)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
}

// The problem's content. Leaving out a field that a check varies would serve one problem's plan for another, and the
// check would then compare that plan with itself and pass.
function problemKey(problem: PlanProblem): string {
  const options = problem.options
    .map(
      (o: LaunchOption) =>
        `${o.actualFuel}|${o.actualTime}|${sortedEntries(o.yieldVector)}|${sortedEntries(o.legendaryYieldVector)}` +
        (o.nights === undefined ? '' : `|n${o.nights}`) +
        // An `event` and an `overhang` copy of one launch are identical in every number above.
        (o.variant === undefined ? '' : `|v${o.variant}`) +
        (o.atStartSeconds === undefined ? '' : `|s${o.atStartSeconds}`)
    )
    .join(';');
  const dag = [...problem.dag.keys()]
    .sort()
    .map(id => {
      const node = problem.dag.get(id)!;
      const children = node.children.map(c => `${c.nodeId}:${c.qty}`).join(',');
      return `${id}~${node.isLeaf ? 1 : 0}~${node.legendaryCraftProbability}~${children}`;
    })
    .join(';');
  const budget = problem.craftBudget
    ? `${problem.craftBudget.capacity}~${sortedEntries(problem.craftBudget.unitPrices)}`
    : '';
  return [
    problem.targets.join(','),
    problem.fuelCapacity,
    problem.timeCapacityPerSlot,
    ...(problem.nightsPerSlot === undefined ? [] : [`nights${problem.nightsPerSlot}`]),
    ...(problem.sleep === undefined ? [] : [`sleep${problem.sleep.sleepSeconds}/${problem.sleep.horizonSeconds}`]),
    ...(problem.sleep?.wakeOffsetSeconds === undefined ? [] : [`wake${problem.sleep.wakeOffsetSeconds}`]),
    ...(problem.eventWindowSeconds === undefined ? [] : [`window${problem.eventWindowSeconds}`]),
    ...(problem.fuelingRate === undefined ? [] : [`pad${problem.fuelingRate}`]),
    budget,
    problem.slots,
    sortedEntries(problem.ownedStock),
    dag,
    options,
  ].join('##');
}

// Copied going into and out of the cache, so that a check altering its result does not alter a later hit.
function copyResult(result: PlanResult): PlanResult {
  return {
    allocation: result.allocation.slice(),
    reported: result.reported
      ? { jointProbability: result.reported.jointProbability, perTarget: result.reported.perTarget.slice() }
      : undefined,
    ...(result.calendar === undefined ? {} : { calendar: result.calendar.map(slot => slot.map(l => ({ ...l }))) }),
    ...(result.layoutStats === undefined ? {} : { layoutStats: { ...result.layoutStats } }),
  };
}

// What a candidate reported about laying out its plans (`PlanResult.layoutStats`), summed over fresh solves. For the
// scorecard only: nothing scores or gates on it.
export interface LayoutTally {
  solves: number;
  plansTrimmed: number;
  launchesTrimmed: number;
  overnightTrimmed: number;
  layoutSolves: number;
  marginResolves: number;
  verifierRetries: number;
  // Doubled launches flown at 1x, because the layout could not start them inside the 2x window.
  plansDemoted: number;
  launchesDemoted: number;
  // 1x launches that went up inside the 2x window and so flew doubled.
  launchesPromoted: number;
}

const layoutTallies = new WeakMap<Planner, LayoutTally>();

function emptyTally(): LayoutTally {
  return {
    solves: 0,
    plansTrimmed: 0,
    launchesTrimmed: 0,
    overnightTrimmed: 0,
    layoutSolves: 0,
    marginResolves: 0,
    verifierRetries: 0,
    plansDemoted: 0,
    launchesDemoted: 0,
    launchesPromoted: 0,
  };
}

// Returns the tally so far and resets it.
export function takeLayoutTally(planner: Planner): LayoutTally {
  const t = layoutTallies.get(planner) ?? emptyTally();
  layoutTallies.set(planner, emptyTally());
  return t;
}

function tallyLayout(planner: Planner, result: PlanResult): void {
  const stats = result.layoutStats;
  if (stats === undefined) return;
  const t = layoutTallies.get(planner) ?? emptyTally();
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  t.solves++;
  if (n(stats.launchesTrimmed) > 0) t.plansTrimmed++;
  t.launchesTrimmed += n(stats.launchesTrimmed);
  t.overnightTrimmed += n(stats.overnightTrimmed);
  t.layoutSolves += n(stats.layoutSolves);
  t.marginResolves += n(stats.marginResolves);
  t.verifierRetries += n(stats.verifierRetries);
  if (n(stats.launchesDemoted) > 0) t.plansDemoted++;
  t.launchesDemoted += n(stats.launchesDemoted);
  t.launchesPromoted += n(stats.launchesPromoted);
  layoutTallies.set(planner, t);
}

// The judge caches its LP template on the identity of an `OracleInstance`, so equal problems have to share one.
// `buildProblem` makes a new `PlanProblem` every run, hence the key by content behind the one by identity.
const instanceCache = new WeakMap<PlanProblem, OracleInstance>();
const INSTANCE_CACHE_MAX = 128;
const instancesByKey = new Map<string, OracleInstance>();

export function oracleInstanceOf(problem: PlanProblem): OracleInstance {
  const known = instanceCache.get(problem);
  if (known) return known;
  const key = problemKey(problem);
  let instance = instancesByKey.get(key);
  if (!instance) {
    instance = {
      label: 'arena',
      seed: 0,
      options: problem.options as LaunchOption[],
      dag: problem.dag,
      targets: problem.targets as string[],
      fuelCapacity: problem.fuelCapacity,
      timeCapacityPerSlot: problem.timeCapacityPerSlot,
      ownedStock: problem.ownedStock as Map<string, number>,
      craftBudget: problem.craftBudget,
    };
    if (instancesByKey.size >= INSTANCE_CACHE_MAX) instancesByKey.clear();
    instancesByKey.set(key, instance);
  }
  instanceCache.set(problem, instance);
  return instance;
}

// What C0 reports. A result outside the contract is a finding, so nothing here throws.
function contractBreaches(problem: PlanProblem, result: PlanResult): string[] {
  const out: string[] = [];
  const alloc = result.allocation;
  if (!Array.isArray(alloc)) {
    out.push('allocation is not an array');
    return out;
  }
  if (alloc.length !== problem.options.length) {
    out.push(`allocation has ${alloc.length} entries for a menu of ${problem.options.length}`);
    return out;
  }
  for (let i = 0; i < alloc.length; i++) {
    const n = alloc[i];
    if (!Number.isFinite(n)) {
      out.push(`allocation[${i}] is ${n}`);
      break;
    }
    if (n < 0) {
      out.push(`allocation[${i}] is negative (${n})`);
      break;
    }
    if (!Number.isInteger(n)) {
      out.push(`allocation[${i}] is fractional (${n}); missions are indivisible`);
      break;
    }
  }
  if (result.reported) {
    const r = result.reported;
    if (!Number.isFinite(r.jointProbability)) {
      out.push(`reported.jointProbability is ${r.jointProbability}`);
    }
    if (r.perTarget.length !== problem.targets.length) {
      out.push(`reported.perTarget has ${r.perTarget.length} entries for ${problem.targets.length} target(s)`);
    }
  }
  return out;
}

export interface Budgets {
  fuel: number;
  totalTime: number;
  // Sleep windows the plan flies through, summed over launches.
  totalNights: number;
  pack: PackVerdict;
}

export function budgetsOf(problem: PlanProblem, alloc: readonly number[]): Budgets {
  let fuel = 0;
  let totalTime = 0;
  let totalNights = 0;
  let doubled = 0;
  const durations: number[] = [];
  const nights: number[] = [];
  const variants: (string | undefined)[] = [];
  const counts: number[] = [];
  for (let i = 0; i < alloc.length; i++) {
    const n = alloc[i];
    if (!(n > 0)) continue;
    const o = problem.options[i];
    fuel += n * o.actualFuel;
    totalTime += n * o.actualTime;
    totalNights += n * (o.nights ?? 0);
    if (isDoubled(o)) doubled += n;
    durations.push(o.actualTime);
    nights.push(o.nights ?? 0);
    variants.push(o.variant);
    counts.push(n);
  }
  // A plan of daytime, undoubled launches spends only seconds, and the one-budget rule judges it.
  const withNights = problem.nightsPerSlot !== undefined && totalNights > 0;
  if (!withNights && doubled === 0) {
    return {
      fuel,
      totalTime,
      totalNights,
      pack: packFeasible(durations, counts, problem.timeCapacityPerSlot, problem.slots),
    };
  }
  // Per launch: waking seconds, then nights, then `event` seconds and `overhang` launches. The last two read the
  // labels, which is stricter than the calendar's rule (ARENA.md, "The 2x capacity window").
  const window = problem.eventWindowSeconds ?? 0;
  const costs = durations.map((d, j) => [
    d,
    ...(withNights ? [nights[j]] : []),
    ...(doubled > 0 ? [variants[j] === 'event' ? d : 0, variants[j] === 'overhang' ? 1 : 0] : []),
  ]);
  const capacities = [
    problem.timeCapacityPerSlot,
    ...(withNights ? [problem.nightsPerSlot!] : []),
    ...(doubled > 0 ? [window, window > 0 ? 1 : 0] : []),
  ];
  return { fuel, totalTime, totalNights, pack: packFeasibleBudgets(costs, counts, capacities, problem.slots) };
}

// The golden egg budget is not checked, because no allocation can breach it: it limits the craft split, which the judge
// chooses under the same cap (`../oracle/evaluate.ts`).
export function feasible(problem: PlanProblem, alloc: readonly number[]): boolean {
  const b = budgetsOf(problem, alloc);
  return fuelWithinCapacity(b.fuel, problem.fuelCapacity) && b.pack === 'packs';
}

export interface Solved {
  problem: PlanProblem;
  result: PlanResult;
  allocation: number[];
  breaches: string[];
  // The harness's own valuation of `allocation`.
  judged: OracleJointEvaluation;
  joint: number;
  elapsedMs: number;
  day: CalendarDay;
}

export function run(planner: Planner, inst: ArenaInstance, over: SolveOverrides = {}): Solved {
  const problem = buildProblem(inst, over);
  const cache = over.fresh ? null : cacheFor(planner);
  const key = cache ? problemKey(problem) : '';
  const hit = cache?.get(key);
  const started = performance.now();
  const result = hit ? copyResult(hit.result) : planner(problem);
  const elapsedMs = hit ? hit.elapsedMs : performance.now() - started;
  if (!hit) tallyLayout(planner, result);

  const breaches = contractBreaches(problem, result);
  // Only a well-formed result is cached, because `copyResult` assumes the arrays the contract promises.
  if (cache && !hit && breaches.length === 0) {
    if (cache.size >= PLAN_CACHE_MAX) cache.clear();
    cache.set(key, { result: copyResult(result), elapsedMs });
  }
  // C0 reports a malformed allocation. It is clamped here so that the other checks still have something to score.
  const allocation = new Array<number>(problem.options.length).fill(0);
  if (Array.isArray(result.allocation)) {
    for (let i = 0; i < allocation.length; i++) {
      const n = result.allocation[i];
      allocation[i] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
  }

  const judged = evaluateAllocationJoint(oracleInstanceOf(problem), allocation);
  return {
    problem,
    result,
    allocation,
    breaches,
    judged,
    joint: judged.jointProbability,
    elapsedMs,
    day: dayOf(inst, over),
  };
}

export function signature(s: Solved): string {
  return s.allocation
    .map((n, i) => (n > 0 ? `${i}:${n}` : ''))
    .filter(Boolean)
    .join('|');
}
