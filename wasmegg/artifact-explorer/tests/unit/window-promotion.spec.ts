// A launch is doubled if and only if it goes up inside the 2x window, so the layout promotes every 1x launch it finds
// there (`lib/mission-optimizer/solver/SPEC.md` section 16). The plans are checked by the arena's own calendar checker
// and packer, which share no code with the solver.

import { describe, expect, it } from 'vitest';
import { capacityVariants } from 'lib/mission-optimizer/capacity';
import { sleepCapacity, sleepVariants } from 'lib/mission-optimizer/sleep';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { buildModel } from 'lib/mission-optimizer/solver/model';
import { solveWith } from 'lib/mission-optimizer/solver/solve';
import { DAY_SECONDS } from 'lib/mission-optimizer/solver/types';
import type { LaunchOption } from 'lib/mission-optimizer/types';
import { calendarFaults } from '../arena/calendar';
import { feasible } from '../arena/harness';
import { mulberry32 } from '../oracle/generate';
import { HOUR as H, craftDag, craftProblem, groupCounts, makeOpt, steeringLogJoint } from './spec-helpers';

const solve = await loadHighs();

interface Case {
  menu: LaunchOption[];
  // All in seconds; `sleep` 0 is no sleep window.
  horizon: number;
  sleep: number;
  window: number;
  fuel: number;
  pCraft: number;
}

function problemOf({ menu, horizon, sleep, window, fuel, pCraft }: Case) {
  const capacity = sleep > 0 ? sleepCapacity(horizon, sleep) : null;
  return craftProblem(capacityVariants(sleep > 0 ? sleepVariants(menu, sleep) : menu, window), {
    dag: craftDag(pCraft),
    fuelCapacity: fuel,
    timeCapacityPerSlot: capacity ? capacity.wakingSecondsPerSlot : horizon,
    ...(capacity && { nightsPerSlot: capacity.nightsPerSlot, sleep: { sleepSeconds: sleep, horizonSeconds: horizon } }),
    eventWindowSeconds: window,
  });
}

// The day as the arena's calendar checker takes it.
const dayOf = ({ horizon, sleep, window }: Case) => ({
  sleepSeconds: sleep,
  horizonSeconds: horizon,
  slots: 3,
  eventWindowSeconds: window,
});

describe('a 1x launch inside the 2x window is flown doubled', () => {
  it('doubles every launch when the window outlasts the plan', () => {
    // The probability saturates here, so the MILP gains nothing by doubling every launch and may leave some at 1x. The
    // layout has to promote those.
    const menu = [makeOpt(1, 0.1 * H, [['B', 4]])];
    const instance = { menu, horizon: 12 * H, sleep: 0, window: 48 * H, fuel: 33, pCraft: 0.1 };
    const problem = problemOf(instance);
    const result = solveWith(problem, solve, undefined, { report: true });
    expect(calendarFaults(result.calendar, problem.options, result.allocation, dayOf(instance))).toEqual([]);
    const launches = result.calendar!.flat();
    expect(launches.length).toBe(33);
    expect(launches.every(l => l.doubled)).toBe(true);
    // Each slot's last launch is its overhang, and the rest are event launches.
    for (const slot of result.calendar!) {
      const variants = slot.map(l => problem.options[l.option].variant);
      expect(variants.slice(0, -1).every(v => v === 'event')).toBe(true);
      expect(variants.at(-1)).toBe('overhang');
    }
    expect(feasible(problem, result.allocation)).toBe(true);
  });

  it('doubles every launch inside the window on random problems, with sleep and without', () => {
    const rnd = mulberry32(999);
    const below = (n: number) => Math.floor(rnd() * n);
    const oneOf = (values: number[]) => values[below(values.length)];
    let promoted = 0;
    let comparedWithMilp = 0;
    for (let n = 0; n < 36; n++) {
      // Each draw advances the generator, so reordering these changes every later instance.
      const menu = Array.from({ length: 2 + below(3) }, () => {
        const hours = oneOf([0.1, 0.5, 1, 2, 3, 4, 5.88, 8, 10.8, 13, 20, 30]);
        return makeOpt(1 + below(3), hours * H, [['B', 1 + below(4)]]);
      });
      const sleep = n % 2 === 0 ? 0 : oneOf([6, 8, 10, 12]) * H;
      const window = oneOf([0.5, 1, 6, 16, 20, 30, 48]) * H;
      const horizon = oneOf([0.5, 1, 2, 3]) * DAY_SECONDS;
      const fuel = 5 + below(50);
      const instance = { menu, horizon, sleep, window, fuel, pCraft: oneOf([0.005, 0.02, 0.1]) };
      const problem = problemOf(instance);
      const result = solveWith(problem, solve, undefined, { report: true });
      const faults = calendarFaults(result.calendar, problem.options, result.allocation, dayOf(instance));
      expect(faults, `instance ${n}`).toEqual([]);
      for (const slot of result.calendar!)
        for (const l of slot) if (l.launchAt < window - 1e-6) expect(l.doubled, `instance ${n}`).toBe(true);
      // The arena's packer accepts the promoted variants.
      expect(feasible(problem, result.allocation), `instance ${n}`).toBe(true);
      // Promotion only raises the joint, so with nothing trimmed or demoted the plan is at least what the MILP planned.
      const stats = result.layoutStats;
      if (stats) {
        promoted += stats.launchesPromoted ?? 0;
        if (stats.launchesTrimmed === 0 && stats.launchesDemoted === 0 && stats.plannedLogJoint !== undefined) {
          const model = buildModel(problem);
          const delivered = steeringLogJoint(model, groupCounts(model, result.allocation));
          expect(delivered).toBeGreaterThanOrEqual(stats.plannedLogJoint - 1e-9);
          comparedWithMilp++;
        }
      }
    }
    expect(promoted).toBeGreaterThan(0);
    expect(comparedWithMilp).toBeGreaterThan(0);
  }, 600_000);
});
