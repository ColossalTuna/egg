// SOL-27: a plan that beat the empty one by less than the tolerance the solver ranks plans with was thrown away, and
// the optimizer launched nothing. Any better plan has to be kept.
import { describe, it, expect } from 'vitest';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { evaluateCounts, EXACT_PRECISION } from 'lib/mission-optimizer/solver/evaluator';
import { craftDag, makeOpt } from '../unit/spec-helpers';

const solve = await loadHighs();
const Q = -Math.log(1 - 0.1);
// Owned stock for crafts * Q = ln 2, which is a probability of 0.5 without a launch.
const OWNED = Math.LN2 / Q;

function run(deltaNats: number) {
  // At that point one more craft adds Q nats. Three launches fit, one per slot.
  const perLaunch = deltaNats / Q / 3;
  const problem = {
    options: [makeOpt(0, 1, [['B', perLaunch]])],
    dag: craftDag(0.1),
    targets: ['A'],
    fuelCapacity: 1,
    timeCapacityPerSlot: 1,
    slots: 3,
    ownedStock: new Map([['B', OWNED]]),
  };
  const res = solveWith(problem, solve, undefined, { report: true });
  const model = buildModel(problem);
  const full = evaluateCounts(model, [3], EXACT_PRECISION).logJoint;
  const empty = evaluateCounts(model, [0], EXACT_PRECISION).logJoint;
  return { res, gain: full - empty };
}

describe('SOL-27 small gain over the empty plan', () => {
  for (const delta of [1e-5, 1e-6, 1e-7, 5e-8, 1e-8, 1e-9]) {
    it(`true gain ~ ${delta} nats`, () => {
      const { res, gain } = run(delta);
      expect(gain).toBeGreaterThan(delta * 0.5);
      expect(res.allocation[0], `gain ${gain}`).toBe(3);
    });
  }
});
