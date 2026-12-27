// The judge: what an integer allocation over the option groups is worth, in nats (natural-log units, so 0.69 nats is a
// factor of two). The arena grades the same allocations with its own evaluator (`tests/oracle/evaluate.ts`).

import type { Group, Model } from './model';
import { gPrime, goldenSectionArgmax, logHit } from '../objective';
import { simplexMax, type SimplexSolution } from './simplex';

// The craft counts behind `scores`, from the same LP point, which are also the ones the user is shown.
export interface CraftSplit {
  byCraftable: number[]; // pooled, parallel to `model.craftables`
  byTarget: number[]; // parallel to `model.sortedTargets`; 0 where a target has no craft column
}

export interface EvalResult {
  logJoint: number; // nats; -Infinity when any score is <= 0
  scores: number[]; // per target; +Infinity for a prob-1 craft
  crafts: CraftSplit;
}

// The craft LP the judge scores over. It carries the same craft budget row as the MILP (`milp.ts`): without it the
// judge would credit the plan with crafts it cannot afford, and report too high a joint (SPEC.md section 3).
interface CraftLp {
  rows: readonly (readonly number[])[];
  rhs: number[]; // inventory per item, then the budget capacity when the row is present
}

function craftLpOf(model: Model, inventoryByItem: number[]): CraftLp {
  if (!Number.isFinite(model.craftBudgetCapacity)) return { rows: model.consRows, rhs: inventoryByItem };
  return {
    rows: [...model.consRows, model.craftPrices],
    rhs: [...inventoryByItem, model.craftBudgetCapacity],
  };
}

// Throws unless the simplex proves its point optimal. Every caller reads the solution as a maximum, and a 'stalled' one
// is only a lower bound. Retrying cannot help: the stall belongs to the tableau at that basis, and `simplexMax`'s
// termination rests on the pricing rule that chose it. `solve.ts` and `layout-draft.ts` rank a plan whose judgment
// throws below every other. No stall was seen over the arena's four instances and 72 generated oracle ones.
function solveCraft(lp: CraftLp, c: number[]): SimplexSolution {
  const solution = simplexMax(lp.rows, lp.rhs, c);
  if (solution.status !== 'optimal') {
    throw new Error(`simplex: craft LP ${solution.status} with no optimality certificate`);
  }
  return solution;
}

function maxWeightedCraft(lp: CraftLp, nCraftables: number, idx: number, c0: number): SimplexSolution {
  const c = new Array<number>(nCraftables).fill(0);
  c[idx] = c0;
  return solveCraft(lp, c);
}

// Whether any amount of `root` can be crafted. Decided on the recipe and not by the LP, whose floats answer "zero or
// positive?" with ~1e-30 crafts: those score as -70 nats where the oracle evaluator says -Infinity.
function craftAvailable(model: Model, inventoryByItem: readonly number[], root: number): boolean {
  const memo = new Array<number>(model.craftables.length).fill(-1);
  const visit = (p: number): boolean => {
    if (memo[p] >= 0) return memo[p] === 1;
    // Makes a recipe cycle read as "not craftable" instead of recursing forever. Game recipes have none.
    memo[p] = 0;
    let ok = true;
    for (const child of model.craftChildren[p]) {
      if (!(inventoryByItem[child.itemIdx] > 0) && !(child.childCraft >= 0 && visit(child.childCraft))) {
        ok = false;
        break;
      }
    }
    memo[p] = ok ? 1 : 0;
    return ok;
  };
  return visit(root);
}

export interface EvalPrecision {
  gapTol: number; // in nats
  maxIters: number;
}

// For the figures a plan is reported with (SPEC.md section 5).
export const EXACT_PRECISION: EvalPrecision = { gapTol: 1e-12, maxIters: 2000 };

// For choosing between plans.
export const STEERING_PRECISION: EvalPrecision = { gapTol: 1e-7, maxIters: 600 };

// The targets the craft split is optimized over together, as parallel arrays.
interface JointTargets {
  craftIdx: number[]; // each target's craft column
  Qs: number[];
  legendaryDrops: number[];
}

// A vertex of the craft polytope and its weight in the convex combination that is the current craft vector.
interface ActiveVertex {
  crafts: number[]; // over craftables
  weight: number;
}

// Weights at or below this are dropped, and vertices this close on every target column count as one.
const VERTEX_TOL = 1e-9;

function combine(active: readonly ActiveVertex[], nCraftables: number): number[] {
  const pooled = new Array<number>(nCraftables).fill(0);
  for (const { crafts, weight } of active) {
    for (let j = 0; j < nCraftables; j++) pooled[j] += weight * crafts[j];
  }
  return pooled;
}

// The active set after moving `gamma` of the way toward `vertex`. It merges into a member that agrees with it on the
// target columns: the two differ only in how they route shared ingredients, so every score stays the same.
function stepToward(
  active: ActiveVertex[],
  vertex: number[],
  gamma: number,
  craftIdx: readonly number[]
): ActiveVertex[] {
  for (const member of active) member.weight *= 1 - gamma;
  const same = active.find(member => craftIdx.every(idx => Math.abs(member.crafts[idx] - vertex[idx]) < VERTEX_TOL));
  if (same) same.weight += gamma;
  else active.push({ crafts: vertex, weight: gamma });
  return active.filter(member => member.weight > VERTEX_TOL);
}

// The active set after moving `gamma` directly away from its member `away`.
function stepAway(active: ActiveVertex[], away: ActiveVertex, gamma: number): ActiveVertex[] {
  for (const member of active) member.weight *= 1 + gamma;
  away.weight -= gamma;
  return active.filter(member => member.weight > VERTEX_TOL);
}

// The craft split that maximizes the targets' summed g, by away-step Frank-Wolfe over the craft polytope (the method
// is in SPEC.md's introduction). Plain Frank-Wolfe zig-zags when the optimum lies inside a face, which happens when one
// target is another's ingredient. `pooled` covers every craftable, shared intermediates included, because
// `optimizer-core.ts` reports those too.
function optimizeJointCrafts(
  model: Model,
  lp: CraftLp,
  { craftIdx, Qs, legendaryDrops }: JointTargets,
  { gapTol, maxIters }: EvalPrecision
): { scores: number[]; pooled: number[] } {
  const nCraftables = model.craftables.length;
  const scoresOf = (crafts: readonly number[]) => craftIdx.map((idx, i) => Qs[i] * crafts[idx] + legendaryDrops[i]);

  let active: ActiveVertex[] = craftIdx.map((idx, i) => ({
    crafts: maxWeightedCraft(lp, nCraftables, idx, Qs[i]).primal,
    weight: 1 / craftIdx.length,
  }));
  let pooled = combine(active, nCraftables);

  for (let iter = 0; iter < maxIters; iter++) {
    const grad = scoresOf(pooled).map((s, i) => gPrime(s) * Qs[i]);
    const slopeAt = (crafts: readonly number[]) => grad.reduce((sum, g, i) => sum + g * crafts[craftIdx[i]], 0);

    const objective = new Array<number>(nCraftables).fill(0);
    craftIdx.forEach((idx, i) => (objective[idx] = grad[i]));
    const toward = solveCraft(lp, objective).primal;
    const slopeHere = slopeAt(pooled);
    const gap = slopeAt(toward) - slopeHere;
    if (gap < gapTol) break;

    let away = active[0];
    let lowestSlope = Infinity;
    for (const member of active) {
      const slope = slopeAt(member.crafts);
      if (slope < lowestSlope) {
        lowestSlope = slope;
        away = member;
      }
    }

    // A lone vertex has nothing to step away to, and its `gammaMax` would divide by zero. The first test only guards
    // that: with one vertex the right side of the second is at most 0, and `gap` is positive.
    const goToward = active.length === 1 || gap >= slopeHere - lowestSlope;
    const direction = craftIdx.map(idx => (goToward ? toward[idx] - pooled[idx] : pooled[idx] - away.crafts[idx]));
    // Past this an away step would make the weight of the vertex it leaves negative.
    const gammaMax = goToward ? 1 : away.weight / (1 - away.weight);

    const valueAt = (u: number) => {
      const gamma = u * gammaMax;
      let total = 0;
      craftIdx.forEach((idx, i) => {
        total += logHit(Qs[i] * (pooled[idx] + gamma * direction[i]) + legendaryDrops[i]);
      });
      return total;
    };
    const u = goldenSectionArgmax(valueAt, 100);
    // The stop for a solve where `gPrime` is capped for every target: the gradient is then constant, so the gap never
    // reaches its tolerance (SPEC.md section 5).
    if (!(valueAt(u) > valueAt(0))) break;

    const gamma = u * gammaMax;
    active = goToward ? stepToward(active, toward, gamma, craftIdx) : stepAway(active, away, gamma);
    pooled = combine(active, nCraftables);
  }

  return { scores: scoresOf(pooled), pooled };
}

interface Inventory {
  inventoryByItem: number[];
  legendaryDropsByTarget: number[];
}

function inventoryOf(model: Model, counts: readonly number[]): Inventory {
  const nTargets = model.sortedTargets.length;
  const inventoryByItem = model.baseInventoryByItem.slice();
  const legendaryDropsByTarget = new Array<number>(nTargets).fill(0);
  for (let g = 0; g < model.groups.length; g++) {
    const n = counts[g];
    if (!(n > 0)) continue;
    const grp = model.groups[g];
    for (let i = 0; i < inventoryByItem.length; i++) inventoryByItem[i] += n * grp.yieldByItem[i];
    for (let t = 0; t < nTargets; t++) legendaryDropsByTarget[t] += n * grp.legendaryByTarget[t];
  }
  return { inventoryByItem, legendaryDropsByTarget };
}

// Relative slack on a normalized budget row (fuel axes and gems both normalize to 1).
export const BUDGET_TOL = 1e-9;

// Whether an allocation draws more than a whole budget, given the fraction of it one launch of each group draws.
function overdraws(model: Model, counts: readonly number[], fractionOf: (group: Group) => number): boolean {
  let load = 0;
  for (let g = 0; g < model.groups.length; g++) {
    if (counts[g] > 0) load += counts[g] * fractionOf(model.groups[g]);
  }
  return load > 1 + BUDGET_TOL;
}

// The total gem cap across every launch, checked exactly as the MILP's `gem` row states it.
export function exceedsGemBudget(model: Model, counts: readonly number[]): boolean {
  return Number.isFinite(model.gemBudget) && overdraws(model, counts, group => group.gemFraction);
}

// Every launch budget: each fuel axis, and the total gem cap.
export function exceedsLaunchBudgets(model: Model, counts: readonly number[]): boolean {
  return (
    model.fuelAxes.some((_, a) => overdraws(model, counts, group => group.fuelFractions[a])) ||
    exceedsGemBudget(model, counts)
  );
}

// An allocation over the total gem cap scores -Infinity, with every score 0 and no crafts. That keeps every choice the
// layout makes by this judge inside the cap (SPEC.md section 19).
export function evaluateCounts(
  model: Model,
  counts: readonly number[],
  precision: EvalPrecision = EXACT_PRECISION
): EvalResult {
  if (exceedsGemBudget(model, counts)) {
    const nTargets = model.sortedTargets.length;
    return {
      logJoint: -Infinity,
      scores: new Array<number>(nTargets).fill(0),
      crafts: {
        byCraftable: new Array<number>(model.craftables.length).fill(0),
        byTarget: new Array<number>(nTargets).fill(0),
      },
    };
  }
  const { inventoryByItem, legendaryDropsByTarget } = inventoryOf(model, counts);
  return evaluateAt(model, inventoryByItem, legendaryDropsByTarget, precision);
}

function evaluateAt(
  model: Model,
  inventoryByItem: number[],
  legendaryDropsByTarget: readonly number[],
  precision: EvalPrecision
): EvalResult {
  const Qs = model.Qs;
  const nTargets = model.sortedTargets.length;
  const lp = craftLpOf(model, inventoryByItem);
  const nCraftables = model.craftables.length;
  const scores = new Array<number>(nTargets).fill(0);
  const byTarget = new Array<number>(nTargets).fill(0);
  // The craftable targets, by whether one craft is certain to be legendary.
  const uncertain: number[] = [];
  const certain: number[] = [];
  for (let t = 0; t < nTargets; t++) {
    const idx = model.targetCraftIdx[t];
    if (idx < 0 || !craftAvailable(model, inventoryByItem, idx)) {
      scores[t] = legendaryDropsByTarget[t];
    } else if (Qs[t] === Infinity) {
      // Any craft at all gives certainty, and an infinitesimal one takes nothing from the other targets. The LP is
      // still asked, because a craft budget of exactly 0 does not allow even that.
      const solution = maxWeightedCraft(lp, nCraftables, idx, 1);
      if (solution.objective > 0) {
        scores[t] = Infinity;
        byTarget[t] = solution.primal[idx];
        certain.push(t);
      } else {
        scores[t] = legendaryDropsByTarget[t];
      }
    } else {
      uncertain.push(t);
    }
  }

  let byCraftable = new Array<number>(nCraftables).fill(0);
  if (uncertain.length === 1) {
    const [t] = uncertain;
    const solution = maxWeightedCraft(lp, nCraftables, model.targetCraftIdx[t], Qs[t]);
    scores[t] = solution.objective + legendaryDropsByTarget[t];
    byCraftable = solution.primal;
  } else if (uncertain.length > 1) {
    const joint = optimizeJointCrafts(
      model,
      lp,
      {
        craftIdx: uncertain.map(t => model.targetCraftIdx[t]),
        Qs: uncertain.map(t => Qs[t]),
        legendaryDrops: uncertain.map(t => legendaryDropsByTarget[t]),
      },
      precision
    );
    uncertain.forEach((t, i) => (scores[t] = joint.scores[i]));
    byCraftable = joint.pooled;
  } else if (certain.length > 0) {
    // Nothing else draws on the inventory, so the certain targets share one solve, which gives them counts they can all
    // have at once.
    const c = new Array<number>(nCraftables).fill(0);
    for (const t of certain) c[model.targetCraftIdx[t]] = 1;
    byCraftable = solveCraft(lp, c).primal;
  }
  // With both kinds present, `byCraftable` covers the uncertain targets alone: a certain one is scored on an
  // infinitesimal craft, and pooling its maximum would charge the plan for inventory it was never charged for. Only a
  // synthetic recipe gets here, since game data caps a craft's legendary odds at 10%.
  for (const t of uncertain.length > 0 ? uncertain : certain) byTarget[t] = byCraftable[model.targetCraftIdx[t]];

  let logJoint = 0;
  for (const s of scores) logJoint += logHit(s);
  return { logJoint, scores, crafts: { byCraftable, byTarget } };
}
