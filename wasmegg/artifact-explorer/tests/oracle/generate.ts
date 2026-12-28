// Seeded instance generator for the oracle. Recipes, launch options and probabilities are real game data; the generator
// chooses the targets, the option subset, the budgets and the owned inventory.
//
// Seeds are data, because failures are reported by family and seed: the draws and their order must not change.

import { allPossibleTiers, perfectShipsConfig } from 'lib';
import type { LaunchOption, RecipeDAG } from 'lib/mission-optimizer/types';
import { buildRecipeDag } from '@/lib';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { cmpArtifactTiers } from '@/lib/artifacts';
import { countFeasible } from './enumerate';
import type { OracleInstance } from './evaluate';

export const FAMILIES = [
  'random-single',
  'random-multi',
  'cheap-filler',
  'near-tie',
  'chunky-knapsack',
  'edge',
] as const;
export type Family = (typeof FAMILIES)[number];

const FEASIBLE_CAP = 60_000;
const CRAFTING_LEVELS = [10, 20, 30];
const NUM_SLOTS = 3;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;

export function randInt(rng: Rng, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo + 1));
}

function dyadic(rng: Rng, lo: number, hi: number, denom = 4): number {
  return randInt(rng, Math.round(lo * denom), Math.round(hi * denom)) / denom;
}

export function pick<T>(rng: Rng, items: T[]): T {
  // An empty pool would return `undefined` as a `T`, and fail far from the caller that emptied it.
  if (items.length === 0) throw new RangeError('pick from an empty collection');
  return items[randInt(rng, 0, items.length - 1)];
}

function sample<T>(rng: Rng, items: T[], count: number): T[] {
  const pool = items.slice();
  const out: T[] = [];
  while (out.length < count && pool.length > 0) {
    out.push(pool.splice(randInt(rng, 0, pool.length - 1), 1)[0]);
  }
  return out;
}

// The artifacts that a craft can make legendary.
let candidateTargetsMemo: string[] | null = null;
export function candidateTargets(): string[] {
  if (candidateTargetsMemo === null) {
    candidateTargetsMemo = [...allPossibleTiers]
      .sort(cmpArtifactTiers)
      .filter(tier => tier.craftable)
      .map(tier => tier.id)
      .filter(id => buildRecipeDag([id], 30, null, 0).get(id)!.legendaryCraftProbability > 0);
    if (candidateTargetsMemo.length === 0) {
      throw new Error('no real craftable-legendary targets found in game data');
    }
  }
  return candidateTargetsMemo;
}

interface RealPool {
  dag: RecipeDAG;
  targets: string[];
  contributingOptions: LaunchOption[]; // the launch options with any yield at all
}

const poolCache = new Map<string, RealPool>();
function getPool(targets: string[], craftingLevel: number): RealPool {
  const key = `${targets.join('+')}#${craftingLevel}`;
  let pool = poolCache.get(key);
  if (!pool) {
    const dag = buildRecipeDag(targets, craftingLevel, null, 0);
    // One option per (fuel, time, target): the specs map the solver's plan back onto the options by these three.
    const seen = new Set<string>();
    const options = enumerateLaunchOptions(perfectShipsConfig, dag).filter(o => {
      const tripleKey = `${o.actualFuel}:${o.actualTime}:${o.targetAfxId}`;
      if (seen.has(tripleKey)) {
        return false;
      }
      seen.add(tripleKey);
      return true;
    });
    pool = {
      dag,
      targets,
      contributingOptions: options.filter(o => o.yieldVector.size > 0 || o.legendaryYieldVector.size > 0),
    };
    poolCache.set(key, pool);
  }
  return pool;
}

function pickLevel(rng: Rng, targets: string[]): number {
  // A low crafting level can leave a target with no legendary chance.
  for (const level of sample(rng, CRAFTING_LEVELS, CRAFTING_LEVELS.length)) {
    const dag = buildRecipeDag(targets, level, null, 0);
    if (targets.every(t => dag.get(t)!.legendaryCraftProbability > 0)) {
      return level;
    }
  }
  return 30;
}

function singleTargetPool(rng: Rng): RealPool {
  const targets = [pick(rng, candidateTargets())];
  return getPool(targets, pickLevel(rng, targets));
}

function ingredientsOf(pool: RealPool): string[] {
  return [...pool.dag.keys()].filter(id => !pool.targets.includes(id));
}

function maybeOwnedStock(rng: Rng, pool: RealPool): Map<string, number> {
  const base = new Map<string, number>();
  if (rng() < 0.5) {
    const items = ingredientsOf(pool);
    for (const item of sample(rng, items, randInt(rng, 1, Math.min(3, items.length)))) {
      base.set(item, randInt(rng, 1, 40));
    }
  }
  return base;
}

function optionsByFuel(pool: RealPool): LaunchOption[] {
  return pool.contributingOptions.filter(o => o.actualFuel > 0).sort((a, b) => a.actualFuel - b.actualFuel);
}

function minPositiveFuel(options: LaunchOption[]): number {
  const fuels = options.map(o => o.actualFuel).filter(f => f > 0);
  return fuels.length > 0 ? Math.min(...fuels) : 1;
}

function minTime(options: LaunchOption[]): number {
  return Math.min(...options.map(o => o.actualTime));
}

function finalize(
  label: Family,
  seed: number,
  pool: RealPool,
  options: LaunchOption[],
  fuelCapacity: number,
  timeCapacityPerSlot: number,
  ownedStock: Map<string, number>,
  minFeasible = 24
): OracleInstance | null {
  // See `getPool`: the triples have to be unique.
  const keys = new Set(options.map(o => `${o.actualFuel}:${o.actualTime}:${o.targetAfxId}`));
  if (keys.size !== options.length) {
    throw new Error(`${label} seed ${seed}: duplicate option cost/target triple`);
  }
  // A horizon below the longest mission would leave it unlaunchable.
  const maxDur = Math.max(...options.map(o => o.actualTime));
  let fuel = fuelCapacity;
  let time = Math.max(timeCapacityPerSlot, maxDur);
  for (let attempt = 0; attempt < 25; attempt++) {
    const inst: OracleInstance = {
      label,
      seed,
      options,
      dag: pool.dag,
      targets: pool.targets,
      fuelCapacity: fuel,
      timeCapacityPerSlot: time,
      ownedStock,
    };
    const count = countFeasible(inst, FEASIBLE_CAP);
    if (count !== null) {
      // Too few feasible plans leave nothing to decide.
      return count >= minFeasible ? inst : null;
    }
    fuel *= 0.7;
    time = Math.max(time * 0.7, maxDur);
  }
  return null;
}

// Budgets that pay for a random basket of the options plus up to half as much again, so that a plan can mix them.
function basketBudgets(rng: Rng, options: LaunchOption[]): [number, number] {
  const counts = options.map(() => randInt(rng, 0, 3));
  const [a, b] = sample(
    rng,
    options.map((_, i) => i),
    2
  );
  counts[a] = Math.max(1, counts[a]);
  if (b !== undefined) {
    counts[b] = Math.max(1, counts[b]);
  }
  const fuel = counts.reduce((s, k, i) => s + k * options[i].actualFuel, 0);
  const totalSeconds = counts.reduce((s, k, i) => s + k * options[i].actualTime, 0);
  const maxDur = Math.max(...options.map(o => o.actualTime));
  const time = Math.max(maxDur, totalSeconds / NUM_SLOTS);
  return [fuel * dyadic(rng, 1, 1.5, 8), time * dyadic(rng, 1, 1.5, 8)];
}

// Samples options whose fuel costs are within a factor of 32 of a random one. Costs span many orders of magnitude, so
// an unrestricted sample would be mostly unaffordable under any budget small enough to enumerate.
function bandSample(rng: Rng, contributingOptions: LaunchOption[], count: number): LaunchOption[] {
  const positive = contributingOptions.filter(o => o.actualFuel > 0);
  if (positive.length === 0) {
    return sample(rng, contributingOptions, count);
  }
  const pivot = pick(rng, positive);
  const band = contributingOptions.filter(
    o => o.actualFuel === 0 || (o.actualFuel >= pivot.actualFuel / 32 && o.actualFuel <= pivot.actualFuel * 32)
  );
  return sample(rng, band, count);
}

export function generateInstance(family: Family, seed: number): OracleInstance | null {
  const rng = mulberry32(seed * 6 + FAMILIES.indexOf(family) + 1);

  switch (family) {
    case 'random-single':
    case 'random-multi': {
      const targets = family === 'random-multi' ? sample(rng, candidateTargets(), 2) : [pick(rng, candidateTargets())];
      const pool = getPool(targets, pickLevel(rng, targets));
      if (pool.contributingOptions.length < 2) {
        return null;
      }
      const options = bandSample(
        rng,
        pool.contributingOptions,
        randInt(rng, 3, Math.min(5, pool.contributingOptions.length))
      );
      if (options.length < 2) {
        return null;
      }
      const [fuel, time] = basketBudgets(rng, options);
      return finalize(family, seed, pool, options, fuel, time, maybeOwnedStock(rng, pool));
    }

    case 'cheap-filler': {
      // The fuel budget leaves a remainder that only the cheap mission can use.
      const pool = singleTargetPool(rng);
      const byFuel = optionsByFuel(pool);
      if (byFuel.length < 3) {
        return null;
      }
      const cheap = pick(rng, byFuel.slice(0, Math.max(1, Math.floor(byFuel.length / 4))));
      const expensive = pick(rng, byFuel.slice(-Math.max(1, Math.floor(byFuel.length / 4))));
      if (expensive.actualFuel <= cheap.actualFuel * 2) {
        return null;
      }
      const options = [expensive, cheap];
      if (rng() < 0.5) {
        const mid = pick(rng, byFuel);
        if (!options.includes(mid)) {
          options.push(mid);
        }
      }
      const fuel = expensive.actualFuel * (randInt(rng, 2, 4) + dyadic(rng, 0.1, 0.9, 16));
      const time = Math.max(...options.map(o => o.actualTime)) * dyadic(rng, 3, 10);
      return finalize(family, seed, pool, options, fuel, time, maybeOwnedStock(rng, pool));
    }

    case 'near-tie': {
      // Two missions of nearly equal fuel cost, and sometimes a third.
      const pool = singleTargetPool(rng);
      const byFuel = optionsByFuel(pool);
      if (byFuel.length < 3) {
        return null;
      }
      let bestPair: [LaunchOption, LaunchOption] | null = null;
      let bestRatio = Infinity;
      const start = randInt(rng, 0, Math.max(0, byFuel.length - 6));
      for (let i = start; i < byFuel.length - 1 && i < start + 8; i++) {
        const ratio = byFuel[i + 1].actualFuel / byFuel[i].actualFuel;
        if (ratio < bestRatio && ratio > 1 - 1e-12) {
          bestRatio = ratio;
          bestPair = [byFuel[i], byFuel[i + 1]];
        }
      }
      if (!bestPair) {
        return null;
      }
      const third = pick(rng, byFuel);
      const options = bestPair[0] === third || bestPair[1] === third ? [...bestPair] : [...bestPair, third];
      const [fuel, time] = basketBudgets(rng, options);
      return finalize(family, seed, pool, options, fuel, time, maybeOwnedStock(rng, pool));
    }

    case 'chunky-knapsack': {
      // Expensive missions under a tight budget, where the payoff moves in large steps.
      const pool = singleTargetPool(rng);
      const byFuel = optionsByFuel(pool);
      if (byFuel.length < 4) {
        return null;
      }
      const upperHalf = byFuel.slice(Math.floor(byFuel.length / 2));
      const options = sample(rng, upperHalf, Math.min(randInt(rng, 3, 4), upperHalf.length));
      const [fuel, time] = basketBudgets(rng, options);
      return finalize(family, seed, pool, options, fuel * 0.75, time * 0.75, maybeOwnedStock(rng, pool));
    }

    case 'edge': {
      const pool = singleTargetPool(rng);
      if (pool.contributingOptions.length < 2) {
        return null;
      }
      const variant = seed % 5;
      if (variant === 0) {
        // No fuel, so the answer comes from the owned inventory.
        const base = new Map<string, number>();
        for (const item of ingredientsOf(pool)) {
          if (rng() < 0.7) {
            base.set(item, randInt(rng, 1, 30));
          }
        }
        return finalize(
          family,
          seed,
          pool,
          sample(rng, pool.contributingOptions, 1),
          0,
          minTime(pool.contributingOptions) * 4,
          base,
          0
        );
      }
      if (variant === 1) {
        // Budgets below every option's cost.
        const options = sample(rng, pool.contributingOptions, 2);
        return finalize(
          family,
          seed,
          pool,
          options,
          minPositiveFuel(options) * 0.5,
          minTime(options) * 0.5,
          maybeOwnedStock(rng, pool),
          0
        );
      }
      if (variant === 2) {
        // One mission, and a fuel budget that is an exact multiple of its cost.
        const opt = pick(
          rng,
          pool.contributingOptions.filter(o => o.actualFuel > 0)
        );
        return finalize(
          family,
          seed,
          pool,
          [opt],
          opt.actualFuel * randInt(rng, 1, 8),
          opt.actualTime * 20,
          maybeOwnedStock(rng, pool),
          0
        );
      }
      if (variant === 3) {
        // A mission that drops legendaries directly, when there is one.
        const droppy = pool.contributingOptions.filter(o => o.legendaryYieldVector.size > 0);
        const first = droppy.length > 0 ? pick(rng, droppy) : pick(rng, pool.contributingOptions);
        const second = pick(rng, pool.contributingOptions);
        const options = first === second ? [first] : [first, second];
        const [fuel, time] = basketBudgets(rng, options);
        return finalize(family, seed, pool, options, fuel, time, maybeOwnedStock(rng, pool), 0);
      }
      // Time binds and fuel does not.
      const options = bandSample(rng, pool.contributingOptions, Math.min(3, pool.contributingOptions.length));
      const fuel = options.reduce((total, o) => total + o.actualFuel, 0) * 100;
      const time = minTime(options) * dyadic(rng, 1, 6);
      return finalize(family, seed, pool, options, fuel, time, maybeOwnedStock(rng, pool), 0);
    }
  }
}
