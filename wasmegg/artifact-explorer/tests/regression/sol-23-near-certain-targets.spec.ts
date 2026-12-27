// SOL-23: with two near-certain targets, one MILP on the fixed tangent grid returned plans up to 5.1e-5 nats below the
// best. The refinement rounds have to close that. See SPEC.md section 5.
import { describe, it, expect } from 'vitest';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { logHit } from 'lib/mission-optimizer/objective';
import { makeNode, makeOpt } from '../unit/spec-helpers';

const solve = await loadHighs();

function inst(ra: number, rb: number, cap: number) {
  const dag = new Map([
    ['A', makeNode('A', true)],
    ['B', makeNode('B', true)],
  ]);
  return {
    options: [makeOpt(0, 1, [], [['A', ra]]), makeOpt(0, 1, [], [['B', rb]])],
    dag,
    targets: ['A', 'B'],
    fuelCapacity: 1,
    timeCapacityPerSlot: cap,
    slots: 3,
    ownedStock: new Map<string, number>(),
  };
}

describe('SOL-23 near-certain targets', () => {
  // Theta (rate * 3 * cap) is 9 to 16.
  for (const [ra, rb, cap] of [
    [0.05, 0.05, 100],
    [0.05, 0.04, 100],
    [0.03, 0.05, 100],
    [0.1, 0.1, 50],
    [0.06, 0.05, 90],
  ]) {
    it(`rates ${ra}/${rb}, cap ${cap}`, () => {
      const N = 3 * cap;
      const res = solveWith(inst(ra, rb, cap), solve, undefined);
      const [x, y] = res.allocation;
      let best = -Infinity;
      for (let k = 0; k <= N; k++) {
        const v = logHit(ra * k) + logHit(rb * (N - k));
        if (v > best) best = v;
      }
      const got = logHit(ra * x) + logHit(rb * y);
      expect(best - got).toBeLessThan(1e-7);
    });
  }
});
