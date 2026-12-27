// Malformed or extreme inputs to the solver's model, and the figures read from its answer.
import { describe, expect, it } from 'vitest';
import { ei } from 'lib';
import { buildRecipeDag } from 'lib/mission-optimizer';
import { craftsToProbability } from 'lib/mission-optimizer/objective';
import { optimizeFull, type OptimizeArgs } from 'lib/mission-optimizer/optimizer-core';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { DEFAULT_TUNING, solveWith } from 'lib/mission-optimizer/solver/solve';
import { craftDag, makeNode, makeOpt } from '../unit/spec-helpers';
import type { LaunchOption } from 'lib/mission-optimizer/types';

const base = (
  over: Partial<OptimizeArgs> & Pick<OptimizeArgs, 'options' | 'recipeDag' | 'desiredArtifactNodeIds'>
): OptimizeArgs => ({
  fuelCapacity: 1000,
  timeCapacityPerSlot: 10000,
  ownedStock: new Map(),
  ...over,
});

// SOL-06: building the recipes for a target that has no legendary version threw. Its craft probability has to be 0.
describe('SOL-06: target without a legendary version', () => {
  it('buildRecipeDag does not throw for a T1', () => {
    expect(() => buildRecipeDag(['lunar-totem-1'], 30)).not.toThrow();
  });
  it('buildRecipeDag does not throw for a craftable tier (puzzle-cube-3)', () => {
    expect(() => buildRecipeDag(['puzzle-cube-3'], 30)).not.toThrow();
  });
});

// SOL-18: a craft without a price counted as free, so a golden egg budget of 0 still allowed it. It must not be
// crafted.
describe('SOL-18: missing craft prices and a golden egg budget of 0', () => {
  const run = async (unitPrices: Map<string, number>) => {
    const dag = craftDag(0.1);
    const options = [makeOpt(10, 1000, [['B', 5]])];
    return optimizeFull(
      base({ options, recipeDag: dag, desiredArtifactNodeIds: ['A'], craftBudget: { capacity: 0, unitPrices } })
    );
  };
  it('control: a priced craft is not made', async () => {
    const s = await run(new Map([['A', 100]]));
    expect(s.expectedCrafts).toBeCloseTo(0, 9);
  });
  it('a craft without a price is not made', async () => {
    const s = await run(new Map());
    expect(s.expectedCrafts).toBeCloseTo(0, 9);
  });
});

// SOL-07: for a target without a recipe but with a craft probability, the printed probability depended on the order of
// two options that drop different amounts of it.
describe('SOL-07: target without a recipe, options in either order', () => {
  const LEAF = 'lunar-totem-1';
  const mk = (supply: number): LaunchOption => makeOpt(10, 1000, [[LEAF, supply]], [[LEAF, 0.001]]);
  const run = async (opts: LaunchOption[], pCraft: number) => {
    const dag = new Map([[LEAF, makeNode(LEAF, true, [], pCraft)]]);
    return optimizeFull(base({ options: opts, recipeDag: dag, desiredArtifactNodeIds: [LEAF] }));
  };
  it('control: pCraft 0 gives one probability', async () => {
    const a = await run([mk(1), mk(5)], 0);
    const b = await run([mk(5), mk(1)], 0);
    expect(a.bestProbability).toBeCloseTo(b.bestProbability, 12);
  });
  it('pCraft above 0 gives one probability', async () => {
    const a = await run([mk(1), mk(5)], 0.05);
    const b = await run([mk(5), mk(1)], 0.05);
    expect(a.bestProbability).toBeCloseTo(b.bestProbability, 9);
  });
});

// SOL-14: of two options that differ only in gem cost, the plan could launch the dearer one.
describe('SOL-14: equivalent ships at different gem costs', () => {
  it('launches the cheaper one', async () => {
    const solve = await loadHighs();
    const dag = craftDag(0.1);
    const pricey = makeOpt(10, 1000, [['B', 5]]);
    pricey.cost = 1000;
    const cheap = makeOpt(10, 1000, [['B', 5]]);
    cheap.cost = 10;
    const options = [pricey, cheap];
    const res = solveWith(
      { options, dag, targets: ['A'], fuelCapacity: 1000, timeCapacityPerSlot: 10000, slots: 3, ownedStock: new Map() },
      solve,
      DEFAULT_TUNING
    );
    const used = res.allocation.map((k, i) => (k > 0 ? options[i].cost : null)).filter(x => x !== null);
    expect(used.length).toBeGreaterThan(0);
    expect(Math.max(...(used as number[]))).toBe(10);
  });
});

// SOL-15: two options with the same launch period and different flight times are merged, and the reported running time
// depended on which came first.
describe('SOL-15: merged options with different flight times', () => {
  it('report one running time in either order', async () => {
    const dag = craftDag(0.1);
    const slow = makeOpt(10, 4 * 3600, [['B', 5]]);
    slow.rawTime = 2 * 3600;
    const fast = makeOpt(10, 4 * 3600, [['B', 5]]);
    fast.rawTime = 1 * 3600;
    const args = (options: LaunchOption[]) =>
      base({ options, recipeDag: dag, desiredArtifactNodeIds: ['A'], timeCapacityPerSlot: 40 * 3600 });
    const ab = await optimizeFull(args([slow, fast]));
    const ba = await optimizeFull(args([fast, slow]));
    expect(ab.runningTimeSeconds).toBe(ba.runningTimeSeconds);
  });
});

// SOL-19: with fuel budgets per egg, an egg missing from them counted as unlimited. The player has none of it.
describe('SOL-19: per-egg fuel budgets without one of the eggs', () => {
  it('burns none of it', async () => {
    const dag = craftDag(0.1);
    const opt = makeOpt(1e12, 1000, [['B', 5]]);
    opt.fuelByEgg = new Map([[ei.Egg.INTEGRITY, 1e12]]);
    const s = await optimizeFull(
      base({
        options: [opt],
        recipeDag: dag,
        desiredArtifactNodeIds: ['A'],
        fuelCapacity: 1e15,
        fuelByEggCapacity: new Map([[ei.Egg.KINDNESS, 1e15]]),
      })
    );
    const burned = s.fuelByEgg.get(ei.Egg.INTEGRITY) ?? 0;
    expect(burned).toBe(0);
  });
});

// SOL-21: 1 - exp(-x) loses its digits when x is tiny, so small probabilities were printed wrong. `expm1` keeps them.
describe('SOL-21: precision at tiny probabilities', () => {
  it('drop probability at lambda 1e-13', () => {
    const lam = 1e-13;
    const truth = -Math.expm1(-lam);
    const p = craftsToProbability(0, new Map([['T', lam]]), ['T'], new Map([['T', makeNode('T', true)]]));
    const rel = Math.abs(p.dropProbability - truth) / truth;
    expect(rel).toBeLessThan(1e-6);
  });
  it('best probability at lambda 1e-13', () => {
    const lam = 1e-13;
    const truth = -Math.expm1(-lam);
    const p = craftsToProbability(0, new Map([['T', lam]]), ['T'], new Map([['T', makeNode('T', true)]]));
    expect(Math.abs(p.bestProbability - truth) / truth).toBeLessThan(1e-6);
  });
});

// SOL-22: a joint probability below the smallest double. The solver and the page both have to give 0.
describe('SOL-22: many tiny targets', () => {
  const N = 25;
  const ids = Array.from({ length: N }, (_, i) => `T${String(i).padStart(2, '0')}`);
  const dag = new Map(ids.map(id => [id, makeNode(id, true)] as const));
  // One launch, worth 1e-14 on each target.
  const opts = [
    makeOpt(
      1,
      1,
      [],
      ids.map(id => [id, 1e-14] as [string, number])
    ),
  ];
  it('reports a joint of 1e-350 as 0, from the solver and from the page', async () => {
    const s = await optimizeFull(
      base({ options: opts, recipeDag: dag, desiredArtifactNodeIds: ids, fuelCapacity: 1, timeCapacityPerSlot: 1 })
    );
    const launches = s.choiceHistory.reduce((a, c) => a + c.numShipsLaunched, 0);
    expect(launches).toBe(1);
    const solve = await loadHighs();
    const res = solveWith(
      { options: opts, dag, targets: ids, fuelCapacity: 1, timeCapacityPerSlot: 1, slots: 3, ownedStock: new Map() },
      solve,
      DEFAULT_TUNING,
      { report: true }
    );
    expect(res.reported!.jointProbability).toBe(0);
    expect(s.jointProbability).toBe(0);
    expect(s.jointProbability).toBe(res.reported!.jointProbability);
  });
});
