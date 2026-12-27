// SOL-13: a craftable target without ingredients could be crafted without limit, so the first LP was unbounded and the
// solve stopped without a plan. It has to be scored on its drops alone. See SPEC.md section 1.
import { describe, it, expect } from 'vitest';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { makeNode, makeOpt } from '../unit/spec-helpers';

const solve = await loadHighs();

describe('SOL-13 unbounded scale LP', () => {
  it('plans for a craftable target without ingredients on its drops', () => {
    const dag = new Map([['T', makeNode('T', false, [], 0.1)]]);
    const options = [makeOpt(0, 1, [], [['T', 0.01]])];
    const statuses: string[] = [];
    const spy: typeof solve = (m, l) => {
      const r = solve(m, l);
      statuses.push(r.status);
      return r;
    };
    const res = solveWith(
      { options, dag, targets: ['T'], fuelCapacity: 1, timeCapacityPerSlot: 100, slots: 3, ownedStock: new Map() },
      spy,
      undefined,
      { report: true }
    );
    // The target gets no craft column, so no LP is unbounded.
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).not.toContain('unbounded');
    expect(res.allocation[0]).toBeGreaterThan(0);
    expect(res.reported!.jointProbability).toBeGreaterThan(0.5);
  });
});
