// SOL-10: when HiGHS returned fractional launch counts, the group totals and the slot columns were rounded separately,
// into a plan that does not pack. Such a point has to be dropped. See SPEC.md section 6.
import { describe, it, expect } from 'vitest';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { layoutOf } from 'lib/mission-optimizer/solver/milp';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { packFeasible } from '../arena/pack-feasibility';
import type { MilpSolve, PlanProblem } from 'lib/mission-optimizer/solver/types';
import { makeNode, makeOpt } from '../unit/spec-helpers';

const real = await loadHighs();

describe('SOL-10 fractional HiGHS point', () => {
  it('never emits an allocation that does not pack', () => {
    const ids = ['A', 'B', 'C', 'D'];
    const dag = new Map(ids.map(id => [id, makeNode(id, true)]));
    const options = ids.map(id => makeOpt(0, 1, [], [[id, 0.5]]));
    const problem: PlanProblem = {
      options,
      dag,
      targets: ids,
      fuelCapacity: 1,
      timeCapacityPerSlot: 1, // one launch per slot, 3 in all
      slots: 3,
      ownedStock: new Map(),
    };
    const layout = layoutOf(buildModel(problem), 'oa');
    expect(layout.classes).toBe(1);
    expect(layout.groups).toBe(4);

    // Real HiGHS for the scale LPs. The MILP, which has the integer columns, gets a fractional answer: 0.5 launches for
    // each of the four groups, and [1, 1, 0] for the class they share. Both sum to 2 and the slots fit.
    const solve: MilpSolve = (model, limits) => {
      if (!model.columnIsInteger.some(x => x === 1)) return real(model, limits);
      const v = new Float64Array(model.columnCount);
      v[0] = 1;
      v[1] = 1;
      for (let g = 0; g < 4; g++) v[layout.groupTotalBase + g] = 0.5;
      return { status: 'feasible', objective: 0, columnValues: v };
    };

    const res = solveWith(problem, solve, undefined, { report: false });
    const launches = res.allocation.reduce((a, b) => a + b, 0);
    const durations = options.map(() => 1);
    const verdict = packFeasible(durations, res.allocation, 1, 3);
    expect(verdict, `allocation ${JSON.stringify(res.allocation)} (${launches} launches, 3 fit)`).toBe('packs');
  });
});
