// Targets so easy that a full plan would score in the thousands on them (`lib/mission-optimizer/solver/SPEC.md` section
// 15). A tangent grid scaled to such a score is flat even at its floor, which would leave the MILP nothing to gain from
// launching. `extendedGrid` adds lower tangents.

import { describe, expect, it } from 'vitest';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';
import { DEEPEST_CUT_SCORE, FLAT_FLOOR_SCORE, extendedGrid } from 'lib/mission-optimizer/solver/milp';
import { DEFAULT_TUNING } from 'lib/mission-optimizer/solver/solve';
import { HOUR, craftArgs, makeOpt } from './spec-helpers';

const { sigmaGrid } = DEFAULT_TUNING;
const floor = Math.min(...sigmaGrid);

describe('the tangent grid of a saturated target', () => {
  it('is not extended while the score at its floor is at most FLAT_FLOOR_SCORE', () => {
    expect(extendedGrid(sigmaGrid, FLAT_FLOOR_SCORE / floor)).toBe(sigmaGrid);
    expect(extendedGrid(sigmaGrid, 1e-7)).toBe(sigmaGrid);
  });

  it('continues below its floor, at its own spacing, down to DEEPEST_CUT_SCORE', () => {
    const theta = 8192;
    const grid = extendedGrid(sigmaGrid, theta);
    expect(grid.slice(0, sigmaGrid.length)).toEqual(sigmaGrid);
    const extra = grid.slice(sigmaGrid.length);
    const step = sigmaGrid[49] / sigmaGrid[48];
    expect(extra[0] / floor).toBeCloseTo(step, 12);
    expect(theta * extra[extra.length - 1]).toBeLessThanOrEqual(DEEPEST_CUT_SCORE);
    expect(theta * extra[extra.length - 2]).toBeGreaterThan(DEEPEST_CUT_SCORE);
  });
});

describe('ten- and forty-second ships over three days', () => {
  // Thousands of launches fit a slot, each worth a score of about 0.1, so the target is certain long before the slots
  // are full.
  const settings = [
    {},
    { sleepSeconds: 8 * HOUR },
    { eventWindowSeconds: HOUR },
    { sleepSeconds: 8 * HOUR, eventWindowSeconds: 10 * HOUR },
  ];
  for (const windows of settings) {
    it(`get a plan with a joint probability near 1 (${JSON.stringify(windows)})`, async () => {
      const options = [makeOpt(1, 10, [['B', 1]]), makeOpt(1, 40, [['B', 2]])];
      const sol = await optimizeFull(
        craftArgs(options, { fuelCapacity: 1e9, timeCapacityPerSlot: 72 * HOUR, ...windows })
      );
      expect(sol.choiceHistory.length).toBeGreaterThan(0);
      expect(sol.jointProbability).toBeGreaterThan(0.999);
    });
  }
});
