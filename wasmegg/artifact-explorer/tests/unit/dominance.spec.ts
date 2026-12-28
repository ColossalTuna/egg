// Dominance pruning in `buildModel` (`lib/mission-optimizer/solver/SPEC.md` section 1).

import { describe, expect, it } from 'vitest';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { craftProblem, makeOpt } from './spec-helpers';
import type { LaunchOption } from 'lib/mission-optimizer/types';

const modelOf = (options: LaunchOption[]) =>
  buildModel(craftProblem(options, { fuelCapacity: 100, timeCapacityPerSlot: 1000 }));

describe('dominance pruning', () => {
  it('drops an option another beats on every axis', () => {
    const model = modelOf([makeOpt(2, 20, [['B', 1]]), makeOpt(1, 10, [['B', 2]])]);
    expect(model.groups).toHaveLength(1);
    expect(model.groups[0].members).toEqual([1]);
  });

  it('keeps an option that buys its extra yield with extra cost', () => {
    const model = modelOf([makeOpt(1, 10, [['B', 1]]), makeOpt(2, 20, [['B', 5]])]);
    expect(model.groups).toHaveLength(2);
  });

  it('refuses a dominator whose per-slot count no row bounds', () => {
    // The zero-duration launch beats the other on every axis, but the slot row puts no limit on how many fit. Taking
    // on the other's launches could push its column past the stand-in cap.
    const model = modelOf([makeOpt(1, 0, [['B', 5]]), makeOpt(2, 10, [['B', 1]])]);
    expect(model.groups).toHaveLength(2);
  });

  it('drops the same groups whichever order the menu arrives in', () => {
    const menu: LaunchOption[] = [
      makeOpt(2, 20, [['B', 1]]),
      makeOpt(1, 10, [['B', 2]]),
      makeOpt(3, 5, [['B', 2]]),
      makeOpt(1, 10, [['B', 1]]),
    ];
    const survivors = (options: LaunchOption[]) =>
      modelOf(options).groups.map(g => [...g.fuelFractions, g.timeSeconds, ...g.yieldByItem].join(','));

    const forward = survivors(menu);
    expect(forward.length).toBeLessThan(menu.length);
    expect(survivors([...menu].reverse())).toEqual(forward);
  });
});
