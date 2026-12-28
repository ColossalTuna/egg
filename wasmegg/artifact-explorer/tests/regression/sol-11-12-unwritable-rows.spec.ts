// SOL-11 and SOL-12: finite inputs whose magnitudes no row scale can bring into HiGHS's range made the solve throw. The
// optimizer has to answer with a plan. See SPEC.md section 4.
import { describe, it, expect } from 'vitest';
import { optimizeFull, type OptimizeArgs } from 'lib/mission-optimizer/optimizer-core';
import { makeNode, makeOpt, craftDag } from '../unit/spec-helpers';

const answers = (
  args: Pick<OptimizeArgs, 'options' | 'recipeDag' | 'desiredArtifactNodeIds'> & Partial<OptimizeArgs>
) =>
  expect(
    optimizeFull({ fuelCapacity: 1000, timeCapacityPerSlot: 1000, ownedStock: new Map(), ...args })
  ).resolves.toBeDefined();

const craftA = () => ({
  options: [makeOpt(1, 10, [['B', 1]])],
  recipeDag: craftDag(0.1),
  desiredArtifactNodeIds: ['A'],
});

describe('SOL-11/12 rows no scale can write', () => {
  it('SOL-11a: a fuel budget of 1e21 with option costs 1 and 1e21', async () => {
    await answers({
      options: [makeOpt(1, 10, [], [['A', 0.1]]), makeOpt(1e21, 10, [], [['B', 0.1]])],
      recipeDag: new Map([
        ['A', makeNode('A', true)],
        ['B', makeNode('B', true)],
      ]),
      desiredArtifactNodeIds: ['A', 'B'],
      fuelCapacity: 1e21,
    });
  });

  it('SOL-11b: a craft price of 1e15', async () => {
    await answers({ ...craftA(), craftBudget: { capacity: 1e20, unitPrices: new Map([['A', 1e15]]) } });
  });

  it('SOL-12: owned stock of 1e16', async () => {
    await answers({ ...craftA(), ownedStock: new Map([['B', 1e16]]) });
  });

  it('control: owned stock of 5', async () => {
    await answers({ ...craftA(), ownedStock: new Map([['B', 5]]) });
  });
});
