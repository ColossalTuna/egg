# Brute-force oracle for the artifact optimizer

The oracle checks that `optimizeFull` (design: [`OPTIMIZER.md`](../../../../lib/mission-optimizer/OPTIMIZER.md)) finds the
best plan. On small instances it enumerates every feasible plan with its own packing check and scores the plans with its
own evaluator. `optimizeFull` is the only part of the solver it imports.

It asserts **optimality**: no feasible allocation beats the plan by more than `ORACLE_GAP_TOL`. Feasibility and the
reported figures are the arena's checks C1, C2 and C3 ([`../arena/ARENA.md`](../arena/ARENA.md)).

Instances use real recipes, launch options and crafting probabilities. The generator chooses only the targets, the
mission subset, the budgets and the owned inventory. The loot data changes over time, so reproduce a finding against the
loot data it was found with.

## Running it

```sh
pnpm test                         # calibration probes and the smoke tier, seconds
pnpm test:oracle                  # adds the deep campaign, 25 minutes by default
pnpm repro random-single:1234     # prints one instance, the solver's plan and the oracle's
```

`pnpm repro` runs on `vite-node`, which `package.json` does not list, so the command fails until it is installed.

| Variable                | Default | Meaning                                                                                                             |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `ORACLE_TIME_BUDGET_MS` | 25 min  | wall-clock budget of the deep campaign, which fails if it gets through 50 instances or fewer                        |
| `ORACLE_GAP_TOL`        | `1e-3`  | largest tolerated optimality gap, in absolute probability                                                           |
| `ORACLE_SEED_BASE`      | `1000`  | first seed of the deep campaign; change it for fresh instances (the smoke tier always runs seeds 1 to 3 per family) |
| `ORACLE_REPRO`          | none    | the `<family>:<seed>` for `pnpm repro` when it is given no argument                                                 |

The smoke tier tolerates a gap of 0.05, or `ORACLE_GAP_TOL` if that is larger. The deep campaign uses `ORACLE_GAP_TOL`.

| Family            | Instances                                                            |
| ----------------- | -------------------------------------------------------------------- |
| `random-single`   | one target                                                           |
| `random-multi`    | two targets                                                          |
| `cheap-filler`    | the fuel budget leaves a remainder that only a cheap mission can use |
| `near-tie`        | two missions of nearly equal fuel cost                               |
| `chunky-knapsack` | expensive missions under a tight budget                              |
| `edge`            | budgets of zero or near it, direct legendary drops, time-bound plans |

## Reading a failure

Every failure names its family, its seed and one of these kinds:

- `optimality`: the oracle found a better plan. The oracle also asks `optimizeFull` what that plan is worth, by offering
  it one launch that drops the same things. `CONFIRMED` means the solver agrees that the plan is better. `NOT confirmed`
  means the two evaluators disagree, so suspect the oracle's own model.
- `reconstruction`: the plan could not be mapped back onto the instance's options.
- `oracle`: the plan beat the exhaustive search by more than the ranking error of 1e-6, which is a bug in the oracle.
- `harness`: something threw.

The calibration probes compare both sides with closed-form answers. If one fails, ignore the other results.

## The joint evaluator

`evaluate.ts` maximizes the true objective, where the solver works with tangent lines to it, so an error in the solver's
approximation shows up as a gap.

With one target the problem is a single linear program. Candidates are ranked in float arithmetic, and the near-ties of
the best are evaluated again with an exact rational simplex (`rational.ts`), so the asserted figure has no float error
from the program.

With two or more targets there is no exact stage. The figure comes from an away-step Frank-Wolfe iteration in float
arithmetic. `lib/mission-optimizer/solver/evaluator.ts` uses the same method, but the two were written separately and
neither imports the other. Two choices matter here:

- It starts from the centroid of the vertices that craft the most of one target each. A single vertex leaves the other
  targets without crafts, and there the objective is `-Infinity` and the line search cannot move.
- It uses away steps. One target can be another's ingredient, which can put the optimum on a face of the polytope, where
  plain Frank-Wolfe zigzags instead of converging.
