// SOL-16: a NaN launch period made every mission's time NaN, and the solver dropped them all and returned an empty
// plan. It has to mean no minimum time between launches.
import { describe, expect, it } from 'vitest';
import { perfectShipsConfig } from 'lib';
import { buildRecipeDag } from 'lib/mission-optimizer';
import { enumerateLaunchOptions } from 'lib/mission-optimizer/problem-inputs';
import { optimizeFull } from 'lib/mission-optimizer/optimizer-core';

describe('SOL-16: NaN launch period', () => {
  const dag = buildRecipeDag(['puzzle-cube-4'], 30);
  const run = async (period: number) => {
    const options = enumerateLaunchOptions(perfectShipsConfig, dag, period);
    const sol = await optimizeFull({
      options,
      recipeDag: dag,
      desiredArtifactNodeIds: ['puzzle-cube-4'],
      fuelCapacity: 2e9,
      timeCapacityPerSlot: 3 * 86400,
      ownedStock: new Map(),
    });
    return { options, sol };
  };
  it('control: a period of 0 gives a plan that launches', async () => {
    const { options, sol } = await run(0);
    expect(options.length).toBeGreaterThan(0);
    expect(sol.choiceHistory.length).toBeGreaterThan(0);
  }, 120000);
  it('a NaN period gives a plan that launches', async () => {
    const { sol } = await run(NaN);
    expect(sol.choiceHistory.length).toBeGreaterThan(0);
  }, 120000);
});
