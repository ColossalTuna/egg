// The 2x mission capacity window (`lib/mission-optimizer/solver/SPEC.md` section 11): `PlanProblem.eventWindowSeconds`
// and `LaunchOption.variant` in the model, the duration classes, the `window_k` and `overhang_k` rows, the calendars
// and the verifier.

import { describe, expect, it } from 'vitest';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { layoutOf } from 'lib/mission-optimizer/solver/milp';
import { assertVerified, solveWith } from 'lib/mission-optimizer/solver/solve';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { normalizeProblem, type PlanProblem } from 'lib/mission-optimizer/solver/types';
import { doubledCopiesOnMenu, slotFault } from 'lib/mission-optimizer/solver/verify';
import type { CapacityVariant, LaunchOption } from 'lib/mission-optimizer/types';
import { classRow, craftProblem, flownPerOption, makeOpt, matricesOf } from './spec-helpers';

const solve = await loadHighs();

// The same flight with twice the drops.
function doubled(opt: LaunchOption, variant: CapacityVariant): LaunchOption {
  const twice = (m: Map<string, number>) => new Map([...m].map(([k, q]) => [k, 2 * q]));
  return {
    ...opt,
    id: `${opt.id}::${variant}`,
    variant,
    supplyVector: twice(opt.supplyVector),
    yieldVector: twice(opt.yieldVector),
    legendaryYieldVector: twice(opt.legendaryYieldVector),
  };
}

// Each option, then its `event` copy (when it fits the window) and its `overhang` copy. Unlike `capacityVariants`, it
// adds the overhang copies for a window of 0 too, so that the tests can put doubled options on a menu with no window.
function withDoubles(options: LaunchOption[], window: number): LaunchOption[] {
  return options.flatMap(o => [
    { ...o, variant: 'normal' as const },
    ...(o.actualTime <= window ? [doubled(o, 'event')] : []),
    doubled(o, 'overhang'),
  ]);
}

const problemOf = (options: LaunchOption[], over: Partial<PlanProblem> = {}) =>
  craftProblem(options, { fuelCapacity: 1000, timeCapacityPerSlot: 1000, ...over });

describe('the event window in the model', () => {
  it('keeps a launch and its doubled copies apart, and never merges event into overhang', () => {
    const model = buildModel(problemOf(withDoubles([makeOpt(1, 100, [['B', 1]])], 500), { eventWindowSeconds: 500 }));
    expect(model.groups.map(g => g.variant)).toEqual(['normal', 'event', 'overhang']);
    expect(model.groups.every(g => g.members.length === 1)).toBe(true);
  });

  it('does not prune a launch by its own doubled copy', () => {
    // The doubled copies cost what the normal one does and yield twice as much, so a dominance test that ignored the
    // variant would drop the normal one. The window allows only a few doubled launches a slot, and only the normal
    // one can fill the rest.
    const model = buildModel(problemOf(withDoubles([makeOpt(1, 10, [['B', 1]])], 10), { eventWindowSeconds: 10 }));
    expect(model.groups.map(g => g.variant).sort()).toEqual(['event', 'normal', 'overhang']);
  });

  it('still prunes within a variant', () => {
    // Each of the fast ship's three copies beats the slow ship's copy of the same variant.
    const slow = makeOpt(1, 20, [['B', 1]]);
    const fast = makeOpt(1, 10, [['B', 1]]);
    const model = buildModel(problemOf(withDoubles([slow, fast], 100), { eventWindowSeconds: 100 }));
    expect(model.groups).toHaveLength(3);
    expect(model.groups.every(g => g.timeSeconds === 10)).toBe(true);
  });

  it('drops every doubled option when the problem has no window', () => {
    const options = withDoubles([makeOpt(1, 100, [['B', 1]])], 500);
    for (const extra of [{}, { eventWindowSeconds: 0 }, { eventWindowSeconds: -5 }, { eventWindowSeconds: NaN }]) {
      const model = buildModel(problemOf(options, extra));
      expect(model.eventWindowSeconds).toBe(0);
      expect(model.groups.map(g => g.members)).toEqual([[0]]);
    }
  });

  it('drops an event option longer than the whole window, and a malformed variant', () => {
    const base = makeOpt(1, 100, [['B', 1]]);
    const options = [
      doubled(base, 'event'),
      { ...doubled(base, 'overhang'), variant: 'triple' as unknown as CapacityVariant },
      doubled(base, 'overhang'),
    ];
    const model = buildModel(problemOf(options, { eventWindowSeconds: 99 }));
    expect(model.groups.map(g => g.members)).toEqual([[2]]);
  });

  it('caps a doubled group by the window rows, and keys and bounds classes by variant', () => {
    const options = withDoubles([makeOpt(1, 30, [['B', 1]])], 100);
    const model = buildModel(problemOf(options, { eventWindowSeconds: 100 }));
    const byVariant = Object.fromEntries(model.groups.map(g => [g.variant, g]));
    expect(byVariant.normal.cap).toBe(100);
    expect(byVariant.event.cap).toBe(3 * 3);
    expect(byVariant.overhang.cap).toBe(3);
    const layout = layoutOf(model, 'oa');
    expect(layout.classSeconds).toEqual([30, 30, 30]);
    expect(layout.classVariant).toEqual(['normal', 'event', 'overhang']);
    expect(layout.classCap).toEqual([33, 3, 1]);
  });

  it('writes one window row and one overhang row per slot, over the doubled classes only', () => {
    const options = withDoubles([makeOpt(1, 30, [['B', 1]]), makeOpt(2, 300, [['B', 5]])], 100);
    const { layout, milp } = matricesOf(problemOf(options, { eventWindowSeconds: 100 }));
    const rowOf = (name: string) => {
      const { entries, upper } = classRow(milp, name);
      return { upper, entries: entries.map(e => [layout.classVariant[e.durationClass], e.value]) };
    };
    for (let k = 0; k < 3; k++) {
      // The 300-second launch has no event copy at a 100-second window; the 30-second one has.
      expect(rowOf(`window_k${k}`)).toEqual({ upper: 100, entries: [['event', 30]] });
      expect(rowOf(`overhang_k${k}`)).toEqual({
        upper: 1,
        entries: [
          ['overhang', 1],
          ['overhang', 1],
        ],
      });
    }
  });
});

describe('a problem without an event window', () => {
  const menu = (): LaunchOption[] => [
    makeOpt(2, 20, [['B', 1]]),
    makeOpt(1, 30, [['B', 2]]),
    makeOpt(3, 0, [['B', 4]]),
    makeOpt(1, 30, [['B', 2]]),
    makeOpt(5, 300, [['B', 9]]),
  ];

  it('writes no window rows', () => {
    const { milp } = matricesOf(problemOf(menu()));
    expect(milp.rowNames.some(name => name.startsWith('window_') || name.startsWith('overhang_'))).toBe(false);
  });

  it('builds the same matrices for a zero window, normal variants, or doubled copies with no window', () => {
    const plain = matricesOf(problemOf(menu()));
    const asNormal = () => menu().map(o => ({ ...o, variant: 'normal' as const }));
    const withCopies = () => [...menu(), ...menu().flatMap(o => [doubled(o, 'event'), doubled(o, 'overhang')])];
    const restated: [LaunchOption[], Partial<PlanProblem>][] = [
      [asNormal(), {}],
      [menu(), { eventWindowSeconds: 0 }],
      [asNormal(), { eventWindowSeconds: 0 }],
      [withCopies(), {}],
      [withCopies(), { eventWindowSeconds: 0 }],
    ];
    for (const [options, over] of restated) {
      const other = matricesOf(problemOf(options, over));
      expect(other.milp).toEqual(plain.milp);
      expect(other.scale).toEqual(plain.scale);
    }
  });

  it('returns the same plan for a zero window as for an absent one', () => {
    const options = [makeOpt(1, 10, [['B', 2]]), makeOpt(2, 20, [['B', 5]])];
    const absent = problemOf(options, { fuelCapacity: 50, timeCapacityPerSlot: 100 });
    expect(solveWith({ ...absent, eventWindowSeconds: 0 }, solve)).toEqual(solveWith(absent, solve));
  });
});

describe('the event window in the MILP', () => {
  it('flies the normal launch alongside its doubled copies, up to the window', () => {
    // One 10-second launch, a 10-second window and 100-second slots: per slot, one `event` launch, then the
    // `overhang` at t = 10, then eight more at 1x.
    const options = withDoubles([makeOpt(0, 10, [['B', 1]])], 10);
    const result = solveWith(problemOf(options, { timeCapacityPerSlot: 100, eventWindowSeconds: 10 }), solve);
    expect(result.allocation).toEqual([24, 3, 3]);
  });

  it('doubles exactly one launch per slot when the window is shorter than every launch', () => {
    const options = withDoubles([makeOpt(0, 300, [['B', 1]])], 60);
    expect(options.some(o => o.variant === 'event')).toBe(false);
    const result = solveWith(problemOf(options, { eventWindowSeconds: 60 }), solve);
    expect(result.allocation).toEqual([6, 3]);
  });

  it('reads a negative or infinite window as no window', () => {
    expect(normalizeProblem(problemOf([], { eventWindowSeconds: -1 })).eventWindowSeconds).toBe(0);
    expect(normalizeProblem(problemOf([], { eventWindowSeconds: Infinity })).eventWindowSeconds).toBe(0);
    expect('eventWindowSeconds' in normalizeProblem(problemOf([]))).toBe(false);
  });
});

describe('the calendar of a plan without a sleep window', () => {
  it('flies the allocation, each slot back to back from t = 0', () => {
    const problem = problemOf([makeOpt(1, 30, [['B', 1]]), makeOpt(2, 70, [['B', 3]])], { timeCapacityPerSlot: 100 });
    const result = solveWith(problem, solve);
    expect(result.calendar).toHaveLength(3);
    expect(result.layoutStats).toBeUndefined();
    expect(flownPerOption(result)).toEqual(result.allocation);
    expect(result.allocation.reduce((a, b) => a + b, 0)).toBeGreaterThan(0);
    for (const slot of result.calendar!) {
      let at = 0;
      for (const l of slot) {
        expect(l).toMatchObject({ launchAt: at, nights: 0, doubled: false });
        expect(l.optionId).toBe(problem.options[l.option].id);
        at += l.wakingSeconds;
      }
      expect(at).toBeLessThanOrEqual(100);
    }
  });

  it('spreads the launches so the busiest slot finishes as early as it can', () => {
    // Fuel for three 10-hour launches. The 30-hour horizon would fit all three in one slot.
    const problem = problemOf([makeOpt(1, 10 * 3600, [['B', 1]])], { timeCapacityPerSlot: 30 * 3600, fuelCapacity: 3 });
    const result = solveWith(problem, solve);
    expect(result.allocation).toEqual([3]);
    expect(result.calendar!.map(slot => slot.map(l => l.launchAt))).toEqual([[0], [0], [0]]);
  });

  it('spreads doubled launches within what the window allows each slot', () => {
    // Six 1-hour launches against a 2-hour window: two doubled a slot at most (an event and the overhang).
    const options = withDoubles([makeOpt(1, 3600, [['B', 1]])], 7200);
    const problem = problemOf(options, { eventWindowSeconds: 7200, timeCapacityPerSlot: 10 * 3600, fuelCapacity: 6 });
    const result = solveWith(problem, solve, undefined, { report: true });
    expect(result.calendar!.map(slot => slot.length)).toEqual([2, 2, 2]);
    for (const slot of result.calendar!) {
      expect(slotFault(slot, { sleepSeconds: 0, horizonSeconds: 10 * 3600 }, 7200)).toBeNull();
      expect(slot.every(l => l.doubled)).toBe(true);
    }
  });

  it('is one empty list per slot for the empty plan', () => {
    const result = solveWith(problemOf([makeOpt(1, 30, [['B', 1]])], { targets: [] }), solve);
    expect(result.allocation).toEqual([0]);
    expect(result.calendar).toEqual([[], [], []]);
  });
});

describe('planning through a 2x capacity window', () => {
  it('flies doubled launches first and inside the window, at most one overhang a slot', () => {
    const window = 100;
    const options = withDoubles(
      [makeOpt(1, 30, [['B', 1]]), makeOpt(1, 45, [['B', 2]]), makeOpt(1, 400, [['B', 9]])],
      window
    );
    const problem = problemOf(options, { eventWindowSeconds: window });
    const result = solveWith(problem, solve);
    expect(flownPerOption(result)).toEqual(result.allocation);
    for (const slot of result.calendar!) {
      const variants = slot.map(l => options[l.option].variant);
      // Event launches, then the overhang, then the normal ones.
      const rank = { event: 0, overhang: 1, normal: 2 } as const;
      const ranks = variants.map(v => rank[v!]);
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
      expect(variants.filter(v => v === 'overhang').length).toBeLessThanOrEqual(1);
      for (const l of slot) {
        expect(l.doubled).toBe(options[l.option].variant !== 'normal');
        if (l.doubled) expect(l.launchAt).toBeLessThanOrEqual(window);
      }
      expect(slotFault(slot, { sleepSeconds: 0, horizonSeconds: 1000 }, window)).toBeNull();
      // Doubling costs nothing, so every launch inside the window is doubled, and the slot's last doubled launch is
      // still in the air when the window closes.
      for (const l of slot) expect(l.doubled).toBe(l.launchAt <= window);
      const lastDoubled = slot.filter(l => l.doubled).at(-1)!;
      expect(lastDoubled.launchAt + lastDoubled.wakingSeconds).toBeGreaterThanOrEqual(window);
    }
  });

  it('never plans worse for a longer window', () => {
    const menu = [makeOpt(1, 30, [['B', 1]]), makeOpt(3, 200, [['B', 8]])];
    let previous = -1;
    for (const window of [0, 20, 30, 100, 400, 2000]) {
      const result = solveWith(
        problemOf(withDoubles(menu, window), { eventWindowSeconds: window, fuelCapacity: 40 }),
        solve,
        undefined,
        { report: true }
      );
      const joint = result.reported!.jointProbability;
      expect(joint).toBeGreaterThanOrEqual(previous);
      previous = joint;
    }
  });
});

describe('the verifier holds doubled launches to the window', () => {
  const day = { sleepSeconds: 0, horizonSeconds: 1000 };
  const launch = (launchAt: number, doubled: boolean) => ({ launchAt, wakingSeconds: 50, nights: 0, doubled });

  it('admits a doubled launch at or before the window, and at its very edge', () => {
    expect(slotFault([launch(0, true), launch(50, true), launch(100, false)], day, 50)).toBeNull();
  });

  it('rejects a doubled launch past the window, and any doubled launch without one', () => {
    expect(slotFault([launch(0, false), launch(50, true)], day, 49)).toMatch(/doubled, but the 2x window closes/);
    expect(slotFault([launch(0, true)], day)).toMatch(/doubled with no 2x window/);
    expect(slotFault([launch(0, true)], day, 0)).toMatch(/doubled with no 2x window/);
  });

  it('rejects a 1x launch inside the window that the menu could have doubled there, and nothing else', () => {
    const copies = { eventCopy: true, overhangCopy: true };
    const plain = (launchAt: number) => ({ ...launch(launchAt, false), ...copies });
    // The 1x launch at 50 is the last one inside a window of 60, so it could have been the overhang.
    expect(slotFault([launch(0, true), plain(50)], day, 60)).toMatch(/at 1x inside the 2x window/);
    // With a doubled launch after it, a 1x launch could have been an event launch.
    expect(slotFault([plain(0), launch(50, true)], day, 60)).toMatch(/at 1x inside the 2x window/);
    // Only the copy for its position counts: the overhang copy for the last launch inside, the event copy before it.
    expect(slotFault([launch(0, true), { ...plain(50), overhangCopy: false }], day, 60)).toBeNull();
    expect(slotFault([{ ...plain(0), eventCopy: false }, launch(50, true)], day, 60)).toBeNull();
    // A 1x launch is allowed from the instant the window closes, and anywhere when the menu has no doubled copy of it.
    expect(slotFault([launch(0, true), plain(60)], day, 60)).toBeNull();
    expect(slotFault([launch(0, false), launch(50, false)], day, 60)).toBeNull();
  });

  it("reads a launch's doubled copies off the menu by its numbers", () => {
    const base = makeOpt(1, 30, [['B', 1]]);
    const options = [...withDoubles([base], 60), makeOpt(1, 30, [['B', 3]]), { ...makeOpt(1, 90, [['B', 1]]) }];
    expect(doubledCopiesOnMenu(options)).toEqual([
      { event: true, overhang: true },
      { event: false, overhang: false },
      { event: false, overhang: false },
      { event: false, overhang: false },
      { event: false, overhang: false },
    ]);
    expect(doubledCopiesOnMenu(withDoubles([makeOpt(1, 90, [['B', 1]])], 60))[0]).toEqual({
      event: false,
      overhang: true,
    });
  });

  it('is what `assertVerified` rejects a calendar by', () => {
    const options = withDoubles([makeOpt(1, 30, [['B', 1]])], 60);
    const problem = problemOf(options, { eventWindowSeconds: 60, timeCapacityPerSlot: 300 });
    const result = solveWith(problem, solve);
    const model = buildModel(problem);
    expect(() => assertVerified(problem, model, result.allocation, result.calendar!)).not.toThrow();
    // The same launches with the normal ones first, so a 1x launch goes up at t = 0 and every doubled one after the
    // window. The verifier reports the first fault in the slot, which is the 1x launch.
    const late = result.calendar!.map(slot => {
      const reordered = [...slot.filter(l => !l.doubled), ...slot.filter(l => l.doubled)];
      let end = 0;
      return reordered.map(l => {
        const launchAt = end;
        end += l.wakingSeconds;
        return { ...l, launchAt };
      });
    });
    expect(() => assertVerified(problem, model, result.allocation, late)).toThrow(/at 1x inside the 2x window/);
    const relabelled = result.calendar!.map(slot => slot.map(l => ({ ...l, doubled: false })));
    expect(() => assertVerified(problem, model, result.allocation, relabelled)).toThrow(/as doubled=false/);
  });
});
