// The pipeline must not depend on the order the targets were selected in. Each target's legendary craft probability
// comes from its own crafted count, and results come back in the order the targets were asked for.

import { describe, it, expect } from 'vitest';
import { ei, Inventory } from 'lib';
import { buildRecipeDag } from '@/lib';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { craftProblem, makeNode, makeOpt } from './spec-helpers';
import type { RecipeDAG } from 'lib/mission-optimizer/types';

const Name = ei.ArtifactSpec.Name;
const Level = ei.ArtifactSpec.Level;

const FEATHER = 'phoenix-feather-4';
const CHALICE = 'the-chalice-4';

const solve = await loadHighs();

// A save with 20 previous crafts of one target and none of the other.
function savedInventory(): Inventory {
  return new Inventory({
    artifactStatus: [
      { spec: { name: Name.PHOENIX_FEATHER, level: Level.GREATER }, count: 20 },
      { spec: { name: Name.THE_CHALICE, level: Level.GREATER }, count: 0 },
    ],
  });
}

const probabilitiesIn = (dag: RecipeDAG, ids: string[]) =>
  new Map(ids.map(id => [id, dag.get(id)!.legendaryCraftProbability]));

function craftProbabilities(ids: string[], previousCraftsOverride?: number): Map<string, number> {
  return probabilitiesIn(buildRecipeDag(ids, 30, savedInventory(), previousCraftsOverride), ids);
}

describe('the legendary craft probabilities of buildRecipeDag', () => {
  it('come from each target’s own crafted count', () => {
    const p = craftProbabilities([FEATHER, CHALICE]);
    expect(p.get(FEATHER)!).toBeGreaterThan(p.get(CHALICE)!);
  });

  it('are probabilities, not the percentages craftChance returns', () => {
    // 0.01 is the game's base legendary craft rate at zero previous crafts.
    const fresh = craftProbabilities([FEATHER, CHALICE], 0);
    expect(fresh.get(FEATHER)).toBe(0.01);
    expect(fresh.get(CHALICE)).toBe(0.01);
  });

  it('count an absent save as zero previous crafts', () => {
    const ids = [FEATHER, CHALICE];
    expect(probabilitiesIn(buildRecipeDag(ids, 30), ids)).toEqual(craftProbabilities(ids, 0));
  });

  it('rise with the number of crafts already made', () => {
    // Only the direction is checked, so that a balance change to the game's curve does not break this.
    const p = [0, 1, 20, 200].map(n => craftProbabilities([FEATHER], n).get(FEATHER)!);
    expect(p).toEqual([...p].sort((a, b) => a - b));
    expect(new Set(p).size).toBe(p.length);
    expect(p.at(-1)!).toBeLessThanOrEqual(1);
  });

  it('do not depend on the order the targets were selected in', () => {
    const forward = craftProbabilities([FEATHER, CHALICE]);
    const reversed = craftProbabilities([CHALICE, FEATHER]);
    expect(reversed.get(FEATHER)).toBe(forward.get(FEATHER));
    expect(reversed.get(CHALICE)).toBe(forward.get(CHALICE));
  });

  it('take a manual crafted count for every target', () => {
    const p = craftProbabilities([FEATHER, CHALICE], 20);
    expect(p.get(CHALICE)).toBe(p.get(FEATHER));
    expect(p.get(FEATHER)).toBe(craftProbabilities([FEATHER, CHALICE]).get(FEATHER));
  });
});

describe('a solve with two targets', () => {
  // One shared ingredient, and different craft probabilities so that the two results can be told apart.
  const dag: RecipeDAG = new Map([
    ['A1', makeNode('A1', false, [['C1', 2]], 0.5)],
    ['A2', makeNode('A2', false, [['C1', 2]], 0.8)],
    ['C1', makeNode('C1', true)],
  ]);
  const report = (targets: string[]) => {
    const budgets = { fuelCapacity: 6, timeCapacityPerSlot: 4, ownedStock: new Map([['C1', 4]]) };
    const problem = craftProblem([makeOpt(1, 1, [['C1', 3]])], { dag, targets, ...budgets });
    return solveWith(problem, solve, undefined, { report: true });
  };

  it('makes the same plan in either order, and reports `perTarget` in the order asked for', () => {
    const forward = report(['A1', 'A2']);
    const reversed = report(['A2', 'A1']);

    expect(reversed.allocation).toEqual(forward.allocation);
    expect(reversed.reported!.jointProbability).toBe(forward.reported!.jointProbability);

    // The model works on sorted targets, so the solver has to map the results back.
    const [a1, a2] = forward.reported!.perTarget;
    expect(a1).not.toBe(a2);
    expect(reversed.reported!.perTarget).toEqual([a2, a1]);
  });
});
