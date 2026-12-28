// The night budget (`lib/mission-optimizer/solver/SPEC.md` section 9): `PlanProblem.nightsPerSlot` and
// `LaunchOption.nights` in the model, the duration classes and the `night_k` rows.

import { describe, expect, it } from 'vitest';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { layoutOf } from 'lib/mission-optimizer/solver/milp';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { craftProblem, makeOpt, matricesOf } from './spec-helpers';
import type { PlanProblem } from 'lib/mission-optimizer/solver/types';
import type { LaunchOption } from 'lib/mission-optimizer/types';

const solve = await loadHighs();

// `seconds` are waking seconds.
const opt = (seconds: number, nights: number, yieldB = 1): LaunchOption => ({
  ...makeOpt(1, seconds, [['B', yieldB]]),
  nights,
});

const problemOf = (options: LaunchOption[], over: Partial<PlanProblem> = {}) =>
  craftProblem(options, { fuelCapacity: 1000, timeCapacityPerSlot: 1000, ...over });

describe('the night budget in the model', () => {
  it('does not prune a daytime launch by an overnight one that takes fewer waking seconds', () => {
    const model = buildModel(problemOf([opt(600, 0), opt(100, 1)], { nightsPerSlot: 2 }));
    expect(model.groups.map(g => g.nights).sort()).toEqual([0, 1]);
  });

  it('prunes an overnight launch that takes the same waking seconds as a daytime one', () => {
    const model = buildModel(problemOf([opt(100, 0), opt(100, 1)], { nightsPerSlot: 2 }));
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0].nights).toBe(0);
    expect(model.groups[0].members).toEqual([0]);
  });

  it('drops an option spending more nights than a slot has', () => {
    const model = buildModel(problemOf([opt(100, 2), opt(100, 1)], { nightsPerSlot: 1 }));
    expect(model.groups.map(g => g.members)).toEqual([[1]]);
  });

  it('drops every overnight option when the problem has no sleep window', () => {
    const model = buildModel(problemOf([opt(0, 1), makeOpt(1, 100, [['B', 1]])]));
    expect(model.nightsPerSlot).toBe(0);
    expect(model.groups.map(g => g.members)).toEqual([[1]]);
  });

  it('caps a zero-second overnight launch by nights, so it can prune others', () => {
    // A short ship sent at bedtime takes no waking seconds and one night.
    const model = buildModel(problemOf([opt(0, 1, 2), opt(100, 1)], { nightsPerSlot: 4 }));
    expect(model.groups.map(g => g.members)).toEqual([[0]]);
    expect(model.groups[0].cap).toBe(12);
    const layout = layoutOf(model, 'oa');
    expect(layout.classSeconds).toEqual([0]);
    expect(layout.classNights).toEqual([1]);
    expect(layout.classCap).toEqual([4]);
  });
});

describe('the night budget in the MILP', () => {
  it('flies a zero-second overnight launch once a night in every slot', () => {
    const result = solveWith(problemOf([opt(0, 1)], { nightsPerSlot: 4 }), solve);
    expect(result.allocation).toEqual([12]);
  });

  it('spends each slot’s nights on the launch that yields most per night', () => {
    // Two one-night launches yield 2 and one two-night launch yields 3.
    const result = solveWith(problemOf([opt(0, 1), opt(0, 2, 3)], { nightsPerSlot: 2 }), solve);
    expect(result.allocation).toEqual([0, 3]);
  });

  it('mixes daytime and overnight launches up to both budgets', () => {
    const result = solveWith(problemOf([opt(500, 0), opt(400, 1)], { nightsPerSlot: 1 }), solve);
    // Per slot: one night (one overnight launch, 400 s) and 600 s left (one daytime launch).
    expect(result.allocation).toEqual([3, 3]);
  });
});

describe('a problem without a sleep window', () => {
  const menu = (): LaunchOption[] => [
    makeOpt(2, 20, [['B', 1]]),
    makeOpt(1, 30, [['B', 2]]),
    makeOpt(3, 0, [['B', 4]]),
    makeOpt(1, 30, [['B', 2]]),
    makeOpt(5, 300, [['B', 9]]),
  ];

  it('has no night row, and one class per duration', () => {
    const { layout, milp } = matricesOf(problemOf(menu()));
    expect(milp.rowNames.some(name => name.startsWith('night_'))).toBe(false);
    expect(layout.classNights.every(n => n === 0)).toBe(true);
    expect([...layout.classSeconds].sort((a, b) => a - b)).toEqual([0, 20, 30, 300]);
  });

  it('builds the same MILP when the nights are given as 0', () => {
    const zeroNights = menu().map(o => ({ ...o, nights: 0 }));
    const plain = matricesOf(problemOf(menu())).milp;
    expect(matricesOf(problemOf(zeroNights, { nightsPerSlot: 0 })).milp).toEqual(plain);
  });
});
