// `craftsToProbability` turns expected crafts and drops into the probabilities the card shows.

import { describe, it, expect } from 'vitest';
import { craftsToProbability } from 'lib/mission-optimizer/objective';
import { makeNode } from './spec-helpers';
import type { RecipeDAG } from 'lib/mission-optimizer/types';

const PREC = 9;

describe('craftsToProbability', () => {
  const dagWith = (pCraft: number): RecipeDAG => new Map([['A', makeNode('A', false, [], pCraft)]]);

  it('gives no craft probability at zero crafts, whatever pCraft is', () => {
    // Only pCraft = 1 needs the guard for zero crafts. At any other value the closed form gives 0 by itself.
    for (const pCraft of [0, 0.5, 1]) {
      const r = craftsToProbability(0, new Map(), ['A'], dagWith(pCraft));
      expect(r.craftProbability).toBeCloseTo(0, PREC);
      expect(r.dropProbability).toBeCloseTo(0, PREC);
      expect(r.bestProbability).toBeCloseTo(0, PREC);
    }
  });

  it('gives a craft probability of 1 - (1-p)^craftCount', () => {
    for (const [craftCount, expected] of [
      [1, 0.5],
      [2, 0.75],
      [4, 0.9375],
    ] as const) {
      const r = craftsToProbability(craftCount, new Map(), ['A'], dagWith(0.5));
      expect(r.craftProbability).toBeCloseTo(expected, PREC);
      expect(r.dropProbability).toBeCloseTo(0, PREC);
      expect(r.bestProbability).toBeCloseTo(expected, PREC);
    }
  });

  it('treats a target missing from the DAG as uncraftable', () => {
    const r = craftsToProbability(4, new Map(), ['ghost'], dagWith(0.5));
    expect(r.craftProbability).toBe(0);
    expect(r.bestProbability).toBe(0);
  });

  it('counts only drops when pCraft is 0', () => {
    const r = craftsToProbability(1, new Map([['A', 1]]), ['A'], dagWith(0));
    expect(r.craftProbability).toBeCloseTo(0, PREC);
    expect(r.dropProbability).toBeCloseTo(1 - Math.exp(-1), PREC);
    expect(r.bestProbability).toBeCloseTo(1 - Math.exp(-1), PREC);
  });

  it('gives certainty when pCraft is 1', () => {
    const r = craftsToProbability(2, new Map(), ['A'], dagWith(1.0));
    expect(r.craftProbability).toBeCloseTo(1, PREC);
    expect(r.bestProbability).toBeCloseTo(1, PREC);
  });

  it('gives a drop probability of 1 - exp(-expected drops)', () => {
    const r = craftsToProbability(0, new Map([['A', 2]]), ['A'], dagWith(0));
    expect(r.craftProbability).toBeCloseTo(0, PREC);
    expect(r.dropProbability).toBeCloseTo(1 - Math.exp(-2), PREC);
  });

  it('combines craft and drop by inclusion-exclusion', () => {
    const craft = 0.9375; // p=0.5, craftCount=4
    const drop = 1 - Math.exp(-1);
    const expectedBest = 1 - (1 - craft) * (1 - drop);
    const r = craftsToProbability(4, new Map([['A', 1]]), ['A'], dagWith(0.5));
    expect(r.craftProbability).toBeCloseTo(craft, PREC);
    expect(r.dropProbability).toBeCloseTo(drop, PREC);
    expect(r.bestProbability).toBeCloseTo(expectedBest, PREC);
  });

  it('gives all zeros without targets', () => {
    const r = craftsToProbability(10, new Map([['A', 5]]), [], dagWith(0.9));
    expect(r.craftProbability).toBe(0);
    expect(r.dropProbability).toBe(0);
    expect(r.bestProbability).toBe(0);
  });
});
