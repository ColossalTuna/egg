// The per-target objective g(s) = log(1 - e^-s), its derivative, and the line search Frank-Wolfe runs on it. The judge
// (`solver/evaluator.ts`) and the MILP writer (`solver/milp.ts`) both take g from here, so they agree on it to the last
// bit. Also the step from a craft count to the probabilities the card prints.

import type { RecipeDAG } from './types';

// g(s), computed as log(-expm1(-s)): `1 - exp(-s)` loses its digits to cancellation at the s ~ 1e-13 the arena scores.
export function logHit(s: number): number {
  return s > 0 ? Math.log(-Math.expm1(-s)) : -Infinity;
}

// g' grows like 1/s as s -> 0, so the judge caps it to keep its linearizations finite. The cut generator in
// `solver/milp.ts` must not use the capped form: at s ~ 1e-13 every tangent would get the same slope (`solver/SPEC.md`
// section 4).
const GPRIME_CAP = 1e12;

export function gPrime(s: number): number {
  return s <= 0 ? GPRIME_CAP : Math.min(1 / Math.expm1(s), GPRIME_CAP);
}

// What stands in for an infinite Q in every matrix, since no LP can carry infinity (`solver/SPEC.md` section 4).
const Q_CERTAIN_PROXY = 1e4;

// Q = -log(1 - p), a target's score per craft. Infinity when a craft is certain to be legendary.
export function qOf(craftProbability: number): number {
  if (!(craftProbability > 0)) return 0;
  return craftProbability >= 1 ? Infinity : -Math.log(1 - craftProbability);
}

export function finiteQ(q: number): number {
  return Number.isFinite(q) ? q : Q_CERTAIN_PROXY;
}

const GOLDEN = (Math.sqrt(5) - 1) / 2;

// argmax over [0, 1] of a unimodal (concave) f, which may be -Infinity on part of the interval.
export function goldenSectionArgmax(f: (x: number) => number, iters = 100): number {
  let a = 0;
  let b = 1;
  let c = b - GOLDEN * (b - a);
  let d = a + GOLDEN * (b - a);
  let fc = f(c);
  let fd = f(d);
  for (let i = 0; i < iters; i++) {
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

export interface ProbabilityFields {
  bestProbability: number;
  craftProbability: number;
  dropProbability: number;
}

// 1 - exp(logMiss) for logMiss <= 0. The guard gives 0 where nothing can hit, since `-Math.expm1(0)` is -0.
function hitOf(logMiss: number): number {
  return logMiss < 0 ? -Math.expm1(logMiss) : 0;
}

export function craftsToProbability(
  craftCount: number,
  legendaryYield: Map<string, number>,
  desiredArtifactNodeIds: string[],
  recipeDag: RecipeDAG
): ProbabilityFields {
  if (desiredArtifactNodeIds.length === 0) {
    return { bestProbability: 0, craftProbability: 0, dropProbability: 0 };
  }
  const root = desiredArtifactNodeIds[0];
  const node = recipeDag.get(root);
  const pCraft = node?.legendaryCraftProbability ?? 0;

  // Each probability comes from the log of its miss probability through `expm1`, for the reason `logHit` does it: the
  // card would otherwise print a figure that differs from the one the judge graded.
  const crafts = craftCount > 0 ? craftCount : 0;
  const certainCraft = pCraft >= 1 && crafts > 0;
  const logCraftMiss = pCraft > 0 && crafts > 0 && !certainCraft ? crafts * Math.log1p(-pCraft) : 0;
  const craftProbability = certainCraft ? 1 : hitOf(logCraftMiss);

  const lambda = legendaryYield.get(root) ?? 0;
  const logDropMiss = lambda > 0 ? -lambda : 0;
  const dropProbability = hitOf(logDropMiss);

  const bestProbability = certainCraft ? 1 : hitOf(logCraftMiss + logDropMiss);

  return { bestProbability, craftProbability, dropProbability };
}
