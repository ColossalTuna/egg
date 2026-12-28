// The oracle's evaluator, which is also the arena's judge: the best legendary probability an integer launch allocation
// allows, derived from the documented objective and not from production's evaluator. With one target the figure is
// exact (`rational.ts`); with several it comes from a float Frank-Wolfe. See README.md, "The joint evaluator".

import type { CraftBudget, LaunchOption, RecipeDAG } from 'lib/mission-optimizer/types';
import { Frac } from './rational';
import { simplexMaximize, simplexMaximizeFloat, simplexMaximizeFloatFull } from './simplex';

export interface OracleInstance {
  label: string;
  seed: number;
  options: LaunchOption[];
  dag: RecipeDAG;
  targets: string[];
  fuelCapacity: number;
  timeCapacityPerSlot: number;
  ownedStock: Map<string, number>;
  craftBudget?: CraftBudget;
}

export interface OracleEvaluation {
  score: number; // Q-weighted crafts + direct legendary drops
  lpScore: number; // Q-weighted crafts only
  drops: number;
  probability: number; // 1 - exp(-score)
  expectedCrafts: number | null; // single-target instances only
}

export function targetQ(inst: OracleInstance, target: string): number {
  const node = inst.dag.get(target);
  if (!node) {
    throw new Error(`target ${target} missing from DAG`);
  }
  return -Math.log(1 - node.legendaryCraftProbability);
}

interface LpTemplate {
  craftables: string[];
  items: string[];
  // One conservation row per item, then the golden egg row when there is a cap.
  constraintMatrix: number[][];
  objectiveCoefficients: number[];
  budgetCapacity: number | null; // null when uncapped
  // The same matrix and objective in exact arithmetic, built on first use.
  constraintMatrixFrac: Frac[][] | null;
  objectiveCoefficientsFrac: Frac[] | null;
}

// Keyed on identity, so an instance must not be changed after its first evaluation.
const templateCache = new WeakMap<OracleInstance, LpTemplate>();

function lpTemplate(inst: OracleInstance): LpTemplate {
  let template = templateCache.get(inst);
  if (template) {
    return template;
  }

  const craftables: string[] = [];
  for (const [id, node] of inst.dag) {
    if (!node.isLeaf) {
      craftables.push(id);
    }
  }
  const varIndex = new Map(craftables.map((id, i) => [id, i]));

  const ingredients = new Set<string>();
  for (const node of inst.dag.values()) {
    for (const child of node.children) {
      ingredients.add(child.nodeId);
    }
  }
  const items = [...ingredients];

  const constraintMatrix = items.map(item => {
    const row = new Array<number>(craftables.length).fill(0);
    for (const node of inst.dag.values()) {
      if (node.isLeaf) {
        continue;
      }
      const j = varIndex.get(node.id)!;
      for (const child of node.children) {
        if (child.nodeId === item) {
          row[j] += child.qty;
        }
      }
    }
    const producer = varIndex.get(item);
    if (producer !== undefined) {
      row[producer] -= 1;
    }
    return row;
  });

  const objectiveCoefficients = new Array<number>(craftables.length).fill(0);
  for (const target of inst.targets) {
    const j = varIndex.get(target);
    if (j === undefined) {
      throw new Error(`target ${target} is not craftable`);
    }
    objectiveCoefficients[j] += targetQ(inst, target);
  }

  let budgetCapacity: number | null = null;
  const budget = inst.craftBudget;
  if (budget) {
    if (!Number.isFinite(budget.capacity) || budget.capacity < 0) {
      throw new Error(`craft budget capacity must be finite and non-negative, got ${budget.capacity}`);
    }
    const row = craftables.map(id => {
      const price = budget.unitPrices.get(id) ?? 0;
      return Number.isFinite(price) && price > 0 ? price : 0;
    });
    // With no priced craft there is nothing to cap, whatever the capacity.
    if (row.some(p => p > 0)) {
      constraintMatrix.push(row);
      budgetCapacity = budget.capacity;
    }
  }

  template = {
    craftables,
    items,
    constraintMatrix,
    objectiveCoefficients,
    budgetCapacity,
    constraintMatrixFrac: null,
    objectiveCoefficientsFrac: null,
  };
  templateCache.set(inst, template);
  return template;
}

function rhsFloat(template: LpTemplate, inv: ReadonlyMap<string, number>): number[] {
  const b = template.items.map(item => inv.get(item) ?? 0);
  if (template.budgetCapacity !== null) b.push(template.budgetCapacity);
  return b;
}

function rhsFrac(template: LpTemplate, inv: ReadonlyMap<string, Frac>): Frac[] {
  const b = template.items.map(item => inv.get(item) ?? Frac.ZERO);
  if (template.budgetCapacity !== null) b.push(Frac.fromNumber(template.budgetCapacity));
  return b;
}

function inventoryExact(inst: OracleInstance, allocation: number[]): Map<string, Frac> {
  const inv = new Map<string, Frac>();
  const bump = (item: string, amount: Frac) => {
    inv.set(item, (inv.get(item) ?? Frac.ZERO).add(amount));
  };
  for (const [item, qty] of inst.ownedStock) {
    bump(item, Frac.fromNumber(qty));
  }
  inst.options.forEach((opt, i) => {
    if (allocation[i] === 0) {
      return;
    }
    const count = new Frac(BigInt(allocation[i]));
    for (const [item, qty] of opt.yieldVector) {
      bump(item, count.mul(Frac.fromNumber(qty)));
    }
  });
  return inv;
}

function inventoryFloat(inst: OracleInstance, allocation: number[]): Map<string, number> {
  const inv = new Map(inst.ownedStock);
  inst.options.forEach((opt, i) => {
    if (!allocation[i]) return;
    for (const [item, qty] of opt.yieldVector) {
      inv.set(item, (inv.get(item) ?? 0) + allocation[i] * qty);
    }
  });
  return inv;
}

// Expected legendary drops of `targets`, all together.
function directDrops(inst: OracleInstance, allocation: number[], targets: string[]): number {
  let drops = 0;
  inst.options.forEach((opt, i) => {
    for (const target of targets) {
      drops += allocation[i] * (opt.legendaryYieldVector.get(target) ?? 0);
    }
  });
  return drops;
}

// `evaluateAllocation(...).score` in float arithmetic, for ranking.
export function evaluateAllocationFloat(inst: OracleInstance, allocation: number[]): number {
  const template = lpTemplate(inst);
  const b = rhsFloat(template, inventoryFloat(inst, allocation));
  return (
    simplexMaximizeFloat(template.constraintMatrix, b, template.objectiveCoefficients) +
    directDrops(inst, allocation, inst.targets)
  );
}

export function evaluateAllocation(inst: OracleInstance, allocation: number[]): OracleEvaluation {
  const template = lpTemplate(inst);
  if (!template.constraintMatrixFrac || !template.objectiveCoefficientsFrac) {
    template.constraintMatrixFrac = template.constraintMatrix.map(row => row.map(x => Frac.fromNumber(x)));
    template.objectiveCoefficientsFrac = template.objectiveCoefficients.map(x => Frac.fromNumber(x));
  }
  const b = rhsFrac(template, inventoryExact(inst, allocation));

  const lpScore = simplexMaximize(template.constraintMatrixFrac, b, template.objectiveCoefficientsFrac).toNumber();
  const drops = directDrops(inst, allocation, inst.targets);
  const score = lpScore + drops;
  return {
    score,
    lpScore,
    drops,
    probability: 1 - Math.exp(-score),
    expectedCrafts: inst.targets.length === 1 ? lpScore / targetQ(inst, inst.targets[0]) : null,
  };
}

export interface OracleJointTargetResult {
  nodeId: string;
  score: number; // Q_T * crafts_T + expected direct drops of T
  bestProbability: number; // 1 - exp(-score)
  expectedCrafts: number;
}

export interface OracleJointEvaluation {
  jointProbability: number;
  perTarget: OracleJointTargetResult[];
}

const GOLDEN = (Math.sqrt(5) - 1) / 2;

// argmax over [0, 1] of a function that rises and then falls.
function goldenSectionArgmax(f: (x: number) => number, iterations: number): number {
  let a = 0;
  let b = 1;
  let c = b - GOLDEN * (b - a);
  let d = a + GOLDEN * (b - a);
  let fc = f(c);
  let fd = f(d);
  for (let i = 0; i < iterations; i++) {
    if (fc >= fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - GOLDEN * (b - a);
      fc = f(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + GOLDEN * (b - a);
      fd = f(d);
    }
  }
  return (a + b) / 2;
}

function logHitProbability(s: number): number {
  return s > 0 ? Math.log(-Math.expm1(-s)) : -Infinity;
}

// The derivative of `logHitProbability`, capped because it is infinite at 0.
function logHitSlope(s: number): number {
  const CAP = 1e12;
  return s <= 0 ? CAP : Math.min(1 / Math.expm1(s), CAP);
}

// The craft split of two or more targets, for one allocation. The arrays are parallel to `inst.targets`.
interface JointProblem {
  template: LpTemplate;
  b: number[];
  columns: number[]; // each target's column in the template
  Qs: number[];
  lambdas: number[]; // expected direct drops
}

function jointProblem(inst: OracleInstance, allocation: number[]): JointProblem {
  if (inst.targets.length < 2) {
    throw new Error(`jointProblem requires 2+ targets (got ${inst.targets.length}); one target is a single LP`);
  }
  const template = lpTemplate(inst);
  return {
    template,
    b: rhsFloat(template, inventoryFloat(inst, allocation)),
    columns: inst.targets.map(t => template.craftables.indexOf(t)),
    Qs: inst.targets.map(t => targetQ(inst, t)),
    lambdas: inst.targets.map(t => directDrops(inst, allocation, [t])),
  };
}

const FW_MAX_ITERATIONS = 2000;
const FW_GAP_TOL = 1e-12;
const LINE_SEARCH_ITERATIONS = 100;
// Vertices closer than this are one vertex, and a vertex weighing less than this is dropped.
const VERTEX_TOL = 1e-9;

// Away-step Frank-Wolfe on the sum over targets of `logHitProbability(Q * crafts + lambda)`, started from the centroid
// of the vertices that craft the most of one target each. See README.md, "The joint evaluator".
function optimizeJointFloat(problem: JointProblem): { scores: number[]; crafts: number[] } {
  const { template, b, columns, Qs, lambdas } = problem;
  const n = columns.length;

  // The crafts per target at the vertex that maximizes a linear objective over them.
  const vertexFor = (objective: number[]): number[] => {
    const c = new Array<number>(template.craftables.length).fill(0);
    columns.forEach((column, i) => {
      c[column] = objective[i];
    });
    const { primal } = simplexMaximizeFloatFull(template.constraintMatrix, b, c);
    return columns.map(column => primal[column]);
  };

  // The point is the weighted mean of the active vertices.
  const active = Qs.map((_, i) => ({ crafts: vertexFor(Qs.map((Q, j) => (j === i ? 1 : 0) * Q)), weight: 1 / n }));
  const crafts = new Array<number>(n).fill(0);
  const recomputeCrafts = () => {
    crafts.fill(0);
    for (const av of active) {
      for (let i = 0; i < n; i++) crafts[i] += av.weight * av.crafts[i];
    }
  };
  recomputeCrafts();

  const sameVertex = (a: number[], v: number[]) => a.every((ai, i) => Math.abs(ai - v[i]) < VERTEX_TOL);
  const dot = (grad: number[], v: number[]) => grad.reduce((s, g, i) => s + g * v[i], 0);

  for (let iter = 0; iter < FW_MAX_ITERATIONS; iter++) {
    const grad = crafts.map((craft, i) => logHitSlope(Qs[i] * craft + lambdas[i]) * Qs[i]);
    const towards = vertexFor(grad);

    // An upper bound on the distance to the optimum.
    const gradDotCrafts = dot(grad, crafts);
    const gap = dot(grad, towards) - gradDotCrafts;
    if (gap < FW_GAP_TOL) break;

    let away = active[0];
    let awayDot = Infinity;
    for (const av of active) {
      const v = dot(grad, av.crafts);
      if (v < awayDot) {
        awayDot = v;
        away = av;
      }
    }

    // Move toward the best vertex, or away from the worst active one, whichever climbs faster.
    const forward = gap >= gradDotCrafts - awayDot;
    const direction = forward ? towards.map((v, i) => v - crafts[i]) : crafts.map((v, i) => v - away.crafts[i]);
    const maxStep = forward ? 1 : away.weight / (1 - away.weight);
    const logProbabilityAt = (fraction: number) => {
      const step = fraction * maxStep;
      let total = 0;
      for (let i = 0; i < n; i++) {
        total += logHitProbability(Qs[i] * (crafts[i] + step * direction[i]) + lambdas[i]);
      }
      return total;
    };
    const step = goldenSectionArgmax(logProbabilityAt, LINE_SEARCH_ITERATIONS) * maxStep;

    if (forward) {
      for (const av of active) av.weight *= 1 - step;
      const known = active.find(av => sameVertex(av.crafts, towards));
      if (known) known.weight += step;
      else active.push({ crafts: towards, weight: step });
    } else {
      for (const av of active) av.weight *= 1 + step;
      away.weight -= step;
    }
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].weight <= VERTEX_TOL) active.splice(k, 1);
    }
    recomputeCrafts();
  }

  return { scores: crafts.map((craft, i) => Qs[i] * craft + lambdas[i]), crafts };
}

export function evaluateAllocationJointFloat(inst: OracleInstance, allocation: number[]): number {
  if (inst.targets.length === 1) {
    return 1 - Math.exp(-evaluateAllocationFloat(inst, allocation));
  }
  let logProbability = 0;
  for (const s of optimizeJointFloat(jointProblem(inst, allocation)).scores) logProbability += logHitProbability(s);
  return Math.exp(logProbability);
}

export function evaluateAllocationJoint(inst: OracleInstance, allocation: number[]): OracleJointEvaluation {
  if (inst.targets.length === 1) {
    const single = evaluateAllocation(inst, allocation);
    return {
      jointProbability: single.probability,
      perTarget: [
        {
          nodeId: inst.targets[0],
          score: single.score,
          bestProbability: single.probability,
          expectedCrafts: single.expectedCrafts ?? 0,
        },
      ],
    };
  }

  const { scores, crafts } = optimizeJointFloat(jointProblem(inst, allocation));
  let jointProbability = 1;
  const perTarget = inst.targets.map((nodeId, i) => {
    const score = scores[i];
    const bestProbability = score > 0 ? 1 - Math.exp(-score) : 0;
    jointProbability *= bestProbability;
    return { nodeId, score, bestProbability, expectedCrafts: crafts[i] };
  });
  return { jointProbability, perTarget };
}
