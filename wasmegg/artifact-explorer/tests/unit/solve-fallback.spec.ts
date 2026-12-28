// What a solve does when HiGHS fails on the plan's MILP (`lib/mission-optimizer/solver/SPEC.md` sections 8 and 16). It
// retries once with presolve on. If that fails too, a problem with a 2x window falls back to the plan without the
// window. Without a window, the solve returns the best plan of a single ship if HiGHS stopped with nothing, and throws
// if HiGHS threw.

import { describe, expect, it } from 'vitest';
import { capacityVariants } from 'lib/mission-optimizer/capacity';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import type { MilpLimits, MilpModel, MilpSolve } from 'lib/mission-optimizer/solver/types';
import type { LaunchOption } from 'lib/mission-optimizer/types';
import { calendarFaults } from '../arena/calendar';
import { run } from '../arena/harness';
import { EVENT_REGIMES, generateInstance } from '../arena/instances';
import { highs } from '../arena/solvers/highs';
import { HOUR as H, craftDag, craftProblem, makeNode, makeOpt } from './spec-helpers';

const solve = await loadHighs();

// Only the plan's MILP has tangent cuts. The scale LPs and the layout's MILPs have none.
const isPlanMilp = (model: MilpModel) => model.rowNames.some(name => name.startsWith('cut_t'));
const hasWindow = (model: MilpModel) => model.rowNames.some(name => name.startsWith('overhang_k'));

// `failed` is HiGHS stopping with neither a verdict nor an incumbent. `threw` is HiGHS throwing out of `Highs_run`.
const failed = (model: MilpModel) => ({
  status: 'unknown' as const,
  objective: 0,
  columnValues: new Float64Array(model.columnCount),
});
const threw = (model: MilpModel) => ({ ...failed(model), failure: 'HiGHS error -1' });

const problemOf = (options: LaunchOption[], window?: number) =>
  craftProblem(window ? capacityVariants(options, window) : options, {
    dag: craftDag(0.05),
    fuelCapacity: 12,
    timeCapacityPerSlot: 10 * H,
    ...(window && { eventWindowSeconds: window }),
  });

const menu = () => [makeOpt(1, 2 * H, [['B', 1]]), makeOpt(2, 3 * H, [['B', 3]])];

describe('a plan MILP that HiGHS fails on', () => {
  it('is solved once more with presolve on, and that gives the plan', () => {
    const retries: MilpLimits[] = [];
    let failedOnce = false;
    const flaky: MilpSolve = (model, limits) => {
      if (!isPlanMilp(model)) return solve(model, limits);
      if (!failedOnce) {
        failedOnce = true;
        return failed(model);
      }
      retries.push(limits);
      return solve(model, limits);
    };
    const problem = problemOf(menu(), 4 * H);
    const result = solveWith(problem, flaky, undefined, { report: true });
    expect(retries).toEqual([expect.objectContaining({ retry: true })]);
    const reference = solveWith(problem, solve, undefined, { report: true });
    expect(result.reported!.jointProbability).toBeGreaterThanOrEqual(reference.reported!.jointProbability * (1 - 1e-9));
  });

  it('falls back to the plan without the 2x window, doubling what goes up inside it', () => {
    // Every plan MILP with the window fails, the retry included. The one without it solves.
    const broken: MilpSolve = (model, limits) =>
      isPlanMilp(model) && hasWindow(model) ? failed(model) : solve(model, limits);
    const window = 4 * H;
    const problem = problemOf(menu(), window);
    const result = solveWith(problem, broken, undefined, { report: true });
    const plain = solveWith(problemOf(menu()), solve, undefined, { report: true });
    expect(result.allocation.some(n => n > 0)).toBe(true);
    expect(result.reported!.jointProbability).toBeGreaterThan(plain.reported!.jointProbability);
    const day = { sleepSeconds: 0, horizonSeconds: 10 * H, slots: 3, eventWindowSeconds: window };
    expect(calendarFaults(result.calendar, problem.options, result.allocation, day)).toEqual([]);
    for (const slot of result.calendar!) for (const l of slot) expect(l.doubled).toBe(l.launchAt <= window);
    expect(result.calendar!.flat().length).toBe(plain.calendar!.flat().length);
  });

  it('falls back to the best plan of a single ship when there is no 2x window', () => {
    const broken: MilpSolve = (model, limits) => (isPlanMilp(model) ? failed(model) : solve(model, limits));
    const problem = problemOf(menu());
    const result = solveWith(problem, broken);
    // With 12 fuel, six launches of the 3-hour ship yield 18 B and twelve of the 2-hour ship 12.
    expect(result.allocation).toEqual([0, 6]);
    expect(result.calendar!.map(slot => slot.length)).toEqual([2, 2, 2]);
  });

  it('makes the solve throw when HiGHS throws both times', () => {
    const broken: MilpSolve = (model, limits) => (isPlanMilp(model) ? threw(model) : solve(model, limits));
    expect(() => solveWith(problemOf(menu()), broken)).toThrow('HiGHS failed: HiGHS error -1');
    // The same goes for the scale LPs.
    expect(() => solveWith(problemOf(menu()), threw)).toThrow('HiGHS failed');
    // With a window, the fallback without it is a solve too, and fails the same way.
    expect(() => solveWith(problemOf(menu(), 4 * H), broken)).toThrow('HiGHS failed');
  });

  it('keeps the plan of an earlier round when a refinement round fails', () => {
    const twoTargets = {
      ...problemOf([makeOpt(1, 2 * H, [], [['A', 1e-4]]), makeOpt(1, 3 * H, [], [['C', 0.7]])]),
      dag: new Map([
        ['A', makeNode('A', true)],
        ['C', makeNode('C', true)],
      ]),
      targets: ['A', 'C'],
    };
    let plans = 0;
    const flaky: MilpSolve = (model, limits) =>
      isPlanMilp(model) && ++plans > 1 ? threw(model) : solve(model, limits);
    const result = solveWith(twoTargets, flaky);
    expect(plans).toBeGreaterThan(1);
    expect(result.allocation.every(n => n > 0)).toBe(true);
  });
});

describe('arena seed 2030 with a 2x window straddling the horizon', () => {
  // With presolve off, HiGHS throws "error -1" out of `Highs_run` on this plan's MILP.
  it('has a plan at least as good as the one without the window', () => {
    const drawn = generateInstance(2030);
    const instance = { ...drawn, sleepSeconds: 0 };
    const window = EVENT_REGIMES['straddle-under'](instance);
    const windowed = run(highs.plan, { ...instance, eventWindowSeconds: window });
    const plain = run(highs.plan, { ...instance, eventWindowSeconds: 0 });
    expect(windowed.allocation.some(n => n > 0)).toBe(true);
    expect(plain.joint).toBeGreaterThan(0);
    expect(windowed.joint).toBeGreaterThanOrEqual(plain.joint);
  }, 300_000);
});
