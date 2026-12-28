// Brute-force side of the oracle. Another launch never lowers the objective, and removing one never makes a plan
// infeasible, so the best maximal allocation is the best of all. The packing check is this harness's own.

import {
  evaluateAllocationJoint,
  evaluateAllocationJointFloat,
  OracleInstance,
  OracleJointTargetResult,
} from './evaluate';

const NUM_SLOTS = 3;
const EPS = 1e-9;

// Whether a plan packs depends only on how many missions it has of each duration, so options are grouped by duration.
interface DurationModel {
  durations: number[];
  durIdxByOption: number[];
}

function durationModel(inst: OracleInstance): DurationModel {
  const durations: number[] = [];
  const keyToIdx = new Map<number, number>();
  const durIdxByOption = inst.options.map(o => {
    const d = o.actualTime;
    const key = Math.round(d);
    let idx = keyToIdx.get(key);
    if (idx === undefined) {
      idx = durations.length;
      durations.push(d);
      keyToIdx.set(key, idx);
    }
    return idx;
  });
  return { durations, durIdxByOption };
}

// Whether `durCounts[j]` missions of duration `durations[j]` partition into three slots of `capacity` each. Exact for
// whole seconds, which every generated instance has: loads are rounded to a second in the memo key.
export function packableInto3Bins(
  durCounts: number[],
  durations: number[],
  capacity: number,
  nodeBudget = 500_000
): boolean {
  const m = durCounts.length;
  let total = 0;
  let big = 0;
  for (let j = 0; j < m; j++) {
    const c = durCounts[j];
    if (c <= 0) continue;
    const d = durations[j];
    if (d <= 0) continue;
    if (d > capacity + EPS) return false;
    total += c * d;
    if (d > capacity / 2 + EPS) big += c;
  }
  if (total > NUM_SLOTS * capacity + EPS) return false;
  if (big > NUM_SLOTS) return false;

  const memo = new Map<string, boolean>();
  let nodes = 0;

  const feasible = (start: number, loads: number[]): boolean => {
    let j = start;
    while (j < m && (durCounts[j] <= 0 || durations[j] <= 0)) j++;
    if (j === m) return true;
    if (++nodes > nodeBudget) {
      // Answering `false` here would make the enumeration miss plans without saying so.
      throw new Error(`packableInto3Bins exceeded ${nodeBudget} nodes; instance too large for the exact packing check`);
    }
    const s = [loads[0], loads[1], loads[2]].sort((a, b) => a - b);
    const key = `${j}#${Math.round(s[0])},${Math.round(s[1])},${Math.round(s[2])}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    const c = durCounts[j];
    const d = durations[j];
    const room = (l: number) => Math.floor((capacity - l + EPS) / d);
    let res = false;
    const r0 = Math.min(c, room(loads[0]));
    for (let x0 = 0; x0 <= r0 && !res; x0++) {
      const rem1 = c - x0;
      const r1 = Math.min(rem1, room(loads[1]));
      for (let x1 = 0; x1 <= r1; x1++) {
        const x2 = rem1 - x1;
        const l2 = loads[2] + x2 * d;
        if (l2 > capacity + EPS) continue;
        if (feasible(j + 1, [loads[0] + x0 * d, loads[1] + x1 * d, l2])) {
          res = true;
          break;
        }
      }
    }
    memo.set(key, res);
    return res;
  };

  return feasible(0, [0, 0, 0]);
}

// An upper bound on launches of one option. A mission that takes no time is never launched, as in `optimizeFull`.
function maxByPacking(duration: number, capacity: number): number {
  if (duration <= 0) return 0;
  return NUM_SLOTS * Math.floor(capacity / duration);
}

// Calls `visit` with every feasible allocation, in lexicographic order, until it returns false. `allocation` and
// `durCounts` (missions per duration of `model`) are reused between calls. Returns whether the walk finished.
function forEachFeasible(
  inst: OracleInstance,
  { durations, durIdxByOption }: DurationModel,
  visit: (allocation: number[], durCounts: number[], fuelLeft: number) => boolean
): boolean {
  if (inst.options.some(o => o.actualFuel <= 0 && o.actualTime <= 0)) {
    throw new Error('option with zero fuel and time cost admits unbounded launches; instance is ill-posed');
  }
  const allocation = new Array<number>(inst.options.length).fill(0);
  const durCounts = new Array<number>(durations.length).fill(0);

  const walk = (i: number, fuelLeft: number): boolean => {
    if (i === inst.options.length) return visit(allocation, durCounts, fuelLeft);
    const opt = inst.options[i];
    const dj = durIdxByOption[i];
    // An earlier option may share the duration.
    const base = durCounts[dj];
    const maxK = Math.min(
      opt.actualFuel > 0 ? Math.floor(fuelLeft / opt.actualFuel) : Infinity,
      maxByPacking(opt.actualTime, inst.timeCapacityPerSlot)
    );
    let finished = true;
    for (let k = 0; k <= maxK && finished; k++) {
      durCounts[dj] = base + k;
      // If `k` of them do not pack, no larger count does.
      if (k > 0 && !packableInto3Bins(durCounts, durations, inst.timeCapacityPerSlot)) break;
      allocation[i] = k;
      finished = walk(i + 1, fuelLeft - k * opt.actualFuel);
    }
    durCounts[dj] = base;
    allocation[i] = 0;
    return finished;
  };
  return walk(0, inst.fuelCapacity);
}

// How many feasible allocations there are, or null for more than `cap`.
export function countFeasible(inst: OracleInstance, cap: number): number | null {
  let count = 0;
  const finished = forEachFeasible(inst, durationModel(inst), () => ++count <= cap);
  return finished ? count : null;
}

export interface BruteForceJointResult {
  bestJointProbability: number;
  bestAllocation: number[];
  bestPerTarget: OracleJointTargetResult[];
  feasibleCount: number; // all feasible integer vectors
  evaluatedCount: number; // maximal vectors actually run through the LP
}

// Candidates are ranked with the float evaluator, and every one this close to the best is evaluated again with
// `evaluateAllocationJoint`, so that float error in the ranking cannot cost the optimum.
export const RANKING_SLOP_JOINT = 1e-6;

// The allocation with the highest joint probability, which is what the solver maximizes.
export function bruteForceBestJoint(inst: OracleInstance): BruteForceJointResult {
  const model = durationModel(inst);
  let feasibleCount = 0;
  let evaluatedCount = 0;
  let bestFloat = -Infinity;
  // Everything within the slop of the best so far. Not capped: when all candidates are near-ties, a cap keeps the first
  // ones to arrive and can drop the optimum.
  let finalists: { allocation: number[]; score: number }[] = [];

  const isMaximal = (durCounts: number[], fuelLeft: number): boolean =>
    !inst.options.some((opt, i) => {
      if (opt.actualTime <= 0 || opt.actualFuel > fuelLeft + EPS) return false;
      const dj = model.durIdxByOption[i];
      durCounts[dj] += 1;
      const canAdd = packableInto3Bins(durCounts, model.durations, inst.timeCapacityPerSlot);
      durCounts[dj] -= 1;
      return canAdd;
    });

  forEachFeasible(inst, model, (allocation, durCounts, fuelLeft) => {
    feasibleCount++;
    if (!isMaximal(durCounts, fuelLeft)) return true;
    const score = evaluateAllocationJointFloat(inst, allocation);
    evaluatedCount++;
    if (score > bestFloat) {
      bestFloat = score;
      finalists = finalists.filter(f => f.score > bestFloat - RANKING_SLOP_JOINT);
    }
    if (score > bestFloat - RANKING_SLOP_JOINT) finalists.push({ allocation: allocation.slice(), score });
    return true;
  });

  const best: BruteForceJointResult = {
    bestJointProbability: 0,
    bestAllocation: new Array<number>(inst.options.length).fill(0),
    bestPerTarget: [],
    feasibleCount,
    evaluatedCount,
  };
  for (const { allocation } of finalists) {
    const exact = evaluateAllocationJoint(inst, allocation);
    if (exact.jointProbability > best.bestJointProbability) {
      best.bestJointProbability = exact.jointProbability;
      best.bestAllocation = allocation;
      best.bestPerTarget = exact.perTarget;
    }
  }
  return best;
}
