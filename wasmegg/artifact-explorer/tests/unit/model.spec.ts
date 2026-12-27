// What the solver does with awkward inputs: non-finite quantities, tangent grids that cannot be built, float rounding
// in launch counts, and a target listed twice.

import { describe, expect, it } from 'vitest';
import { DEFAULT_TUNING, envelopeErrorNats, logGrid, solveWith } from 'lib/mission-optimizer/solver/solve';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { craftProblem, makeNode, makeOpt } from './spec-helpers';
import type { LaunchOption, RecipeDAG } from 'lib/mission-optimizer/types';
import { maxLaunches } from 'lib/mission-optimizer/solver/model';
import type { PlanProblem } from 'lib/mission-optimizer/solver/types';

const solve = await loadHighs();

const dag: RecipeDAG = new Map([
  ['A1', makeNode('A1', false, [['B1', 1]], 0.5)],
  ['B1', makeNode('B1', true)],
]);

const problemOf = (options: LaunchOption[], fuelCapacity: number, over: Partial<PlanProblem> = {}) =>
  craftProblem(options, { dag, targets: ['A1'], fuelCapacity, timeCapacityPerSlot: 1000, ...over });

describe('non-finite yields and stock', () => {
  it('drop the option, count as nothing owned, and leave the rest of the plan intact', () => {
    const problem = problemOf(
      [
        makeOpt(1, 1, [['B1', Infinity]]),
        makeOpt(1, 1, [], [['A1', Infinity]]),
        makeOpt(1, 1, [['B1', 1]]), // the only usable option
      ],
      60,
      { ownedStock: new Map([['B1', NaN]]) }
    );
    const result = solveWith(problem, solve);
    expect(result.allocation).toHaveLength(problem.options.length);
    expect(result.allocation.every(n => Number.isFinite(n) && n >= 0)).toBe(true);
    expect(result.allocation[2]).toBeGreaterThan(0);
    expect(result.allocation[0]).toBe(0);
    expect(result.allocation[1]).toBe(0);
  });
});

describe('the default tangent grid', () => {
  it('starts at 1, stays in (0, 1], and errs by under 2e-3 nats', () => {
    const sigmaGrid = DEFAULT_TUNING.sigmaGrid;
    expect(sigmaGrid[0]).toBeCloseTo(1, 12);
    const floor = sigmaGrid[sigmaGrid.length - 1];
    expect(floor).toBeGreaterThan(0);
    expect(floor).toBeLessThan(1);
    expect(envelopeErrorNats(floor, sigmaGrid.length)).toBeLessThan(2e-3);
  });
});

describe('maxLaunches', () => {
  it('fits exactly n launches of a capacity’s nth part, whatever 1/n rounds to', () => {
    // `Math.floor(1 / (1 / 93))` is 92.
    for (const n of [93, 97, 49, 3, 7]) {
      expect(maxLaunches(n, 1)).toBe(n);
      expect(maxLaunches(1, 1 / n)).toBe(n);
    }
  });

  it('returns the largest count the capacity can pay for', () => {
    for (const [capacity, unit] of [
      [1000, 3.3],
      [2.5, 1],
      [1e9, 7.7e-3],
      [0, 5],
    ] as [number, number][]) {
      const n = maxLaunches(capacity, unit);
      expect(n * unit).toBeLessThanOrEqual(capacity * (1 + 1e-12));
      expect((n + 1) * unit).toBeGreaterThan(capacity);
    }
  });
});

describe('logGrid', () => {
  it.each([1, 0, -3, 2.5, NaN])('refuses %p points', count => {
    expect(() => logGrid(1e-2, count)).toThrow(/at least 2 points/);
  });

  it.each([0, 1, 1.5, -1e-2, NaN])('refuses a floor of %p', floor => {
    expect(() => logGrid(floor, 50)).toThrow(/floor must lie in/);
  });
});

describe('a target listed twice', () => {
  it('counts once in the joint probability', () => {
    const options = [makeOpt(1, 1, [['B1', 4]])];
    const once = solveWith(problemOf(options, 20), solve, undefined, { report: true });
    const twice = solveWith(problemOf(options, 20, { targets: ['A1', 'A1'] }), solve, undefined, { report: true });
    expect(once.reported!.jointProbability).toBeGreaterThan(0);
    expect(twice.reported!.jointProbability).toBe(once.reported!.jointProbability);
    expect(twice.allocation).toEqual(once.allocation);
  });
});
