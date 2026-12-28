// SOL-20(b): when the exact evaluation of the final plan threw, the solver dropped its report and craft split, and the
// page printed another joint probability. The evaluation has to be tried again at the lower precision the search uses.
import { describe, expect, it, vi } from 'vitest';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { craftDag, makeOpt } from '../unit/spec-helpers';

const state = vi.hoisted(() => ({ failExact: false }));

vi.mock('lib/mission-optimizer/solver/evaluator', async importOriginal => {
  const real = await importOriginal<typeof import('lib/mission-optimizer/solver/evaluator')>();
  return {
    ...real,
    evaluateCounts: (model: any, counts: any, precision: any) => {
      if (state.failExact && precision === real.EXACT_PRECISION) throw new Error('simplex iteration cap');
      return real.evaluateCounts(model, counts, precision);
    },
  };
});

describe('SOL-20(b): dropped report', () => {
  it('prints the same joint probability when the exact evaluation throws', async () => {
    const run = () =>
      optimizeFull({
        options: [makeOpt(10, 1000, [['B', 5]])],
        recipeDag: craftDag(0.1),
        desiredArtifactNodeIds: ['A'],
        fuelCapacity: 1000,
        timeCapacityPerSlot: 10000,
        ownedStock: new Map(),
      });
    state.failExact = false;
    const ok = await run();
    state.failExact = true;
    const dropped = await run();
    expect(dropped.choiceHistory.length).toBeGreaterThan(0);
    expect(Math.abs(dropped.jointProbability - ok.jointProbability)).toBeLessThan(1e-9);
  });
});
