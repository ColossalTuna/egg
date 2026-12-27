// SOL-04: with one target rare and the other's expected drops able to reach the tens or hundreds, the plan was further
// from the best split of the launches than the tangent grid's stated error allows. It has to stay within ten times that
// error.
import { describe, it, expect } from 'vitest';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith, envelopeErrorNats } from 'lib/mission-optimizer/solver/solve';
import { logHit } from 'lib/mission-optimizer/objective';
import { makeNode, makeOpt } from '../unit/spec-helpers';

const solve = await loadHighs();
const N = 10000; // launches of 1 s, about 3 slots of 3334 s

function inst(rateA: number, rateB: number) {
  const dag = new Map([
    ['A', makeNode('A', true)],
    ['B', makeNode('B', true)],
  ]);
  return {
    options: [makeOpt(0, 1, [], [['A', rateA]]), makeOpt(0, 1, [], [['B', rateB]])],
    dag,
    targets: ['A', 'B'],
    fuelCapacity: 1,
    timeCapacityPerSlot: 3334,
    slots: 3,
    ownedStock: new Map<string, number>(),
  };
}

function value(x: number, y: number, a: number, b: number) {
  return logHit(a * x) + logHit(b * y);
}

describe('SOL-04 a rare target beside a plentiful one', () => {
  for (const [a, b] of [
    [1e-5, 0.02],
    [1e-4, 0.02],
    [1e-6, 0.02],
    [3e-5, 0.02],
    [1e-3, 0.02],
    [3e-3, 0.02],
    [1e-2, 0.02],
    [3e-2, 0.02],
    [0.1, 0.02],
    [1e-3, 0.002],
    [1e-3, 0.005],
    [1e-4, 0.05],
    [1e-3, 0.05],
  ]) {
    it(`A rate ${a}, B rate ${b} `, () => {
      const res = solveWith(inst(a, b), solve, undefined, { report: true });
      const x = res.allocation[0];
      const y = res.allocation[1];
      let best = -Infinity;
      for (let k = 0; k <= N; k++) {
        const v = value(k, N - k, a, b);
        if (v > best) best = v;
      }
      const got = value(x, y, a, b);
      expect(best - got).toBeLessThan(10 * envelopeErrorNats(0.01, 50));
    });
  }
});
