// SOL-05 and SOL-20(a): a target that has no recipe but a craft probability above 0 was scored for crafts it cannot
// have, so the printed probability was above the drops' own and differed from the solver's. Only the drops count.
import { describe, expect, it } from 'vitest';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { DEFAULT_TUNING, solveWith } from 'lib/mission-optimizer/solver/solve';
import { makeNode, makeOpt } from '../unit/spec-helpers';

const LEAF = 'lunar-totem-1';

const dag = new Map([[LEAF, makeNode(LEAF, true, [], 0.05)]]);
const options = [makeOpt(10, 1000, [[LEAF, 100]], [[LEAF, 0.001]])];
const budgets = { fuelCapacity: 1000, timeCapacityPerSlot: 10000 };

const optimizeLeaf = () =>
  optimizeFull({ options, recipeDag: dag, desiredArtifactNodeIds: [LEAF], ...budgets, ownedStock: new Map() });

describe('SOL-05 / SOL-20(a): leaf target with pCraft > 0', () => {
  it('SOL-05: prints the probability of the drops alone', async () => {
    const sol = await optimizeLeaf();
    const launches = sol.choiceHistory.reduce((s, c) => s + c.numShipsLaunched, 0);
    expect(launches).toBeGreaterThan(0);
    const dropOnly = -Math.expm1(-0.001 * launches);
    expect(sol.bestProbability).toBeCloseTo(dropOnly, 6);
    expect(sol.expectedCrafts).toBe(0);
  }, 60000);

  it('SOL-20(a): prints the joint probability the solver reports', async () => {
    const sol = await optimizeLeaf();
    const res = solveWith(
      { options, dag, targets: [LEAF], ...budgets, slots: 3, ownedStock: new Map() },
      await loadHighs(),
      DEFAULT_TUNING,
      { report: true }
    );
    expect(res.reported).toBeDefined();
    expect(Math.abs(sol.jointProbability - res.reported!.jointProbability)).toBeLessThan(1e-9);
  }, 60000);
});
