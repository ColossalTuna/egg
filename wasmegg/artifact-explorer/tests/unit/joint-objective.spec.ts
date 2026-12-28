// The joint (product) objective with a single target, where it reduces to that target's own score.
// See `lib/mission-optimizer/OPTIMIZER.md`.

import { describe, it, expect } from 'vitest';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { simplexMax } from 'lib/mission-optimizer/solver/simplex';
import { craftArgs, craftProblem, makeOpt } from './spec-helpers';

describe('optimizeFull with one target', () => {
  const opt = makeOpt(10, 10, [['B', 1]]);
  const args = craftArgs([opt], { fuelCapacity: 65, timeCapacityPerSlot: 40 });

  // The most of A that `owned` of B can craft. This is the same craft LP the judge solves, so the test below checks the
  // search over launch counts and not the LP.
  const maxCrafts = (owned: number) => {
    const model = buildModel(
      craftProblem([], { fuelCapacity: 0, timeCapacityPerSlot: 0, ownedStock: new Map([['B', owned]]) })
    );
    const c = model.craftables.map((_, i) => (i === model.targetCraftIdx[0] ? 1 : 0));
    return simplexMax(model.consRows, model.baseInventoryByItem, c).objective;
  };

  it('finds the best score over every launch count that fits', async () => {
    const sol = await optimizeFull(args);

    const Q = -Math.log(1 - 0.1);
    const perSlot = Math.floor(args.timeCapacityPerSlot / opt.actualTime);
    const maxLaunches = Math.min(Math.floor(args.fuelCapacity / opt.actualFuel), 3 * perSlot);
    let bestScore = 0;
    for (let launches = 0; launches <= maxLaunches; launches++) {
      bestScore = Math.max(bestScore, Q * maxCrafts(launches));
    }

    expect(sol.bestProbability).toBeCloseTo(1 - Math.exp(-bestScore), 9);
  });

  it('reports jointProbability as that target’s own probability', async () => {
    const sol = await optimizeFull(args);
    expect(sol.perTarget).toHaveLength(1);
    expect(sol.jointProbability).toBeCloseTo(sol.bestProbability, 12);
  });
});
