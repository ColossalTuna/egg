# The solver arena

The arena runs a mission planner over generated instances and checks its plans
against a fixed set of invariants. It judges every plan by its own model of the
rules: its own evaluator, packer, sleep model, capacity model and calendar
verifier. A change to the shipped planner has to clear the arena before it lands.

To write a candidate planner, read the contract (`contract.ts`), the objective
(`lib/mission-optimizer/OPTIMIZER.md`) and the rules below. You do not need the
harness source, and a candidate must not import it.

## The problem

Choose how many of each available mission to launch, to maximize the probability
of getting a legendary of **every** target artifact.

| field                 | meaning                                                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `options`             | The menu of launches, enumerated from the player's ships, research and effort level. The allocation is indexed against this array, in this order. |
| `dag`                 | The recipe graph: what crafts into what, how many of each ingredient a craft uses, and each node's legendary craft chance.                        |
| `targets`             | The desired artifact node ids.                                                                                                                    |
| `fuelCapacity`        | Total fuel for the whole plan.                                                                                                                    |
| `timeCapacityPerSlot` | Seconds available **per slot**. With a sleep window, waking seconds only.                                                                         |
| `nightsPerSlot`       | Whole sleep windows available per slot. Absent: no sleep window. See Sleep.                                                                       |
| `sleep`               | `{ sleepSeconds, horizonSeconds, wakeOffsetSeconds? }`, the day the night budget is cut from. Present exactly when `nightsPerSlot` is.            |
| `eventWindowSeconds`  | Seconds of a 2x capacity event left, from the plan's start. Absent: no event. See The 2x capacity window.                                         |
| `fuelingRate`         | Eggs per second the one fueling pad moves. Absent: fueling is instant. See The fueling pad.                                                       |
| `slots`               | How many missions can be in flight at once. Always 3.                                                                                             |
| `ownedStock`          | Copies of each node the player already owns.                                                                                                      |
| `craftBudget`         | Golden egg cap on the plan's crafts, with a unit price per node. Only A9 supplies one.                                                            |

The harness never sets `fuelAxes` or `gemBudget`, so the arena does not test
per-egg fuel or the gem cap.

Each option's `actualTime` is the seconds it charges its slot. An option may also
carry `nights` (the sleep windows it flies through), a capacity `variant`, and
`atStartSeconds` (a launch at T+0 in the night). The sections below define them.

A planner returns:

- `allocation`: one launch count per entry of `options`, in the same order.
- `calendar`: per slot, its launches in launch order. Required when the problem
  has a sleep window, a 2x window or a fueling pad, optional otherwise.
- `reported`: optional, see Self-reporting.

The objective is the **product** over targets of `1 - exp(-s_T)`. Maximizing the
chance of _any_ target instead would spend everything on the cheapest one.
`tests/oracle/evaluate.ts` is the harness's own implementation and produces every
score. It re-optimizes the craft split for the allocation it is given, so a
planner loses nothing by not working out its own craft accounting.

### Feasibility

Breaking any of these rules fails **C1**, which is a hard failure and not a low
score.

- **Fuel.** `sum_i allocation[i] * options[i].actualFuel <= fuelCapacity`. The
  slack is 1e-9 relative plus 1e-6 absolute, because both sides are float sums.
- **Packing.** The launches split into `slots` groups, each with a summed
  `actualTime` of at most `timeCapacityPerSlot`. This is a 3-way bin packing. A
  plan whose total fits `3 * timeCapacityPerSlot` can still be infeasible.
- **Nights**, when `nightsPerSlot` is present. Each group must also hold at most
  `nightsPerSlot` nights, in the same split. A short ship launched at bedtime has
  `actualTime` 0 and `nights` 1, and it still uses its night. Only a launch that
  costs neither is free.
- **The calendar**, whenever one is required or returned.

C1 decides packing with the packer or the calendar, depending on the problem:

| problem                     | packer                   | calendar                       |
| --------------------------- | ------------------------ | ------------------------------ |
| has a sleep window          | always runs              | required, and must verify      |
| 2x window or pad, no sleep  | runs if none is returned | required, and must verify      |
| no sleep, no window, no pad | runs if none is returned | optional, verified if returned |

Without sleep, a calendar that verifies is itself an arrangement of the plan. It is
stricter than the packer's, because it times every launch.

**The calendar rule** (`calendar.ts`). An entry is `{ option, optionId, launchAt }`,
with `launchAt` in seconds from the plan's start. Other fields are allowed and
ignored. The verifier reads durations, nights and variants off the harness's own
menu and day, never off the candidate's entry. Its tolerance is one microsecond.

- A launch occupies its slot for `actualTime + nights * sleepSeconds`. A T+0
  launch occupies it for `atStartSeconds`.
- It may not start before `t = 0`, or before the previous launch in its slot has
  finished.
- It must start while the player is awake. The start chain is the one exception
  (The fueling pad).
- It must keep the doubling rule (The 2x capacity window) and the pad's order (The
  fueling pad).
- Each slot must be free again by `horizonSeconds`.
- The launches per option must equal the allocation exactly.

**The packer** (`pack-feasibility.ts`). `packFeasible` judges a plan of daytime,
undoubled launches on seconds alone. `packFeasibleBudgets` judges seconds, nights and
the window's budgets together, once a launch in the plan spends a night or flies
doubled. Both are exact, to 1e-9 per budget, unless they run out of search nodes.
Then the verdict is `undecided`, reported as `C1-inconclusive`.

M3, D1 and D2 build plans of their own. The harness has no layout, so it accepts
those by fuel and the packer alone.

**The golden egg budget is not part of feasibility.** Missions cost no golden eggs,
so no allocation can breach `craftBudget`. The cap limits the craft split, which the
judge chooses itself with the budget row in its polytope
(`lib/mission-optimizer/solver/SPEC.md`, introduction). A planner that ignores the cap
only scores worse. The cap is therefore tested by **A9** and has no C1 check.

The harness derives craft prices from the game's price curve in `harness.ts`. A
pricing helper shared with `optimizer-cost.ts` would hide a pricing error from the
judge.

## Sleep

A day is a waking window `W` followed by a sleep window `S`, with
`W + S = D = 86400`. Every day is the same and all three slots share it. Sleep only
forbids launching: ships fly and land through the night. The plan starts at wake-up
unless it has a wake offset.

`sleep.ts` turns the enumerated menu into the menu a sleeping player has. Let `d` be
an option's `actualTime`, which already includes the effort level's launch period.
Each option becomes:

- a **daytime** variant when `d <= W`: `actualTime` `d`, `nights` 0, same `id`;
- an **overnight** variant for each `m` from `max(1, ceil((d - W) / D))` to
  `floor(d / D) + 1`: `actualTime` `max(d - m*S, (m - 1)*W)`, `nights` `m`, id
  suffixed `~night<m>`. Zero-second overnight variants are normal.

Everything else, `rawTime` included, is kept. Options are split before any check
perturbs the menu, so B1 shuffles variants and B6 duplicates one.

The slot budget follows from the horizon `H` (the instance's `timeCapacityPerSlot`).
With `n = floor(H / D)` and `rho = H - n*D`, the problem's `timeCapacityPerSlot` is
`n*W + min(rho, W)` and its `nightsPerSlot` is `n`. A trailing partial night is not
usable. With `S = 0` the menu is unchanged and the problem has no `nights`,
`nightsPerSlot` or `sleep`.

**Wake offset.** The plan may start `x` seconds after the player woke up. Wake-ups
are then at `k*D - x` on the plan's clock, and the slot covers `[x, x + H]` of the
player's day.

- **Awake at the start, `x <= W`.** The first waking window has `W - x` left.
  `timeCapacityPerSlot` is the waking seconds of `[x, x + H]`, and `nightsPerSlot`
  is `floor((x + H) / D)`.
- **In the night at the start, `W < x < D`.** The player is up at `t = 0` only to
  launch, then asleep until `D - x`. The budget is the waking seconds and whole
  nights of `[D, x + H]`. The night the plan starts in is not counted.
  `startVariants` adds each option that lands inside the horizon once more, as a
  launch at T+0 with id suffix `~start`. Its `atStartSeconds` is `d`, the time it
  holds its slot. Its `actualTime` and `nights` are what `[D, min(R, x + H)]` holds,
  where `R` is the first waking instant at or after its landing.

`sleep.wakeOffsetSeconds` is `x`, absent at 0. C1 reads the time of day at
`launchAt + x` and everything else on the plan's own clock. A `~start` launch may go
up only in the start chain of a plan that starts in the night. Without sleep the
offset is ignored. A10-sleep keeps the instance's offset at every step, so one offset
can be awake at one step and in the night at another.

## The 2x capacity window

The game periodically doubles every ship's capacity for 48 hours. A mission launched
inside the window brings home twice its drops, whenever it lands.
`eventWindowSeconds`, `w`, is the seconds left from the plan's start.

`capacity.ts` splits the menu into:

- a **normal** variant: the option as given, `variant: 'normal'`, same `id`;
- an **event** variant when `actualTime <= w`: every drop vector (`supplyVector`,
  `yieldVector`, `legendaryYieldVector`) doubled, id suffixed `::event`;
- an **overhang** variant, always: doubled the same way, id suffixed `::overhang`.

Fuel, seconds, nights and cost are the option's own. The sleep split comes first, so a
doubled overnight launch keeps its nights. With `w = 0` the menu is
unchanged and the problem has no `eventWindowSeconds`.

**The doubling rule**, which the calendar verifier checks:

- An `event` or `overhang` launch must start at or before `w`. Without a window none
  may fly.
- A `normal` launch that starts inside the window, by more than the tolerance, is a
  fault when the menu holds the doubled copy it could have flown. That copy is
  `<id>::overhang` for the slot's last launch inside the window, and `<id>::event`
  for an earlier one.

The verifier reads the launch time and the menu, never the candidate's `doubled`
flag. With sleep as well, `w` is wall-clock time from the plan's start, nights
included, and the rule is the same.

The packer reads the labels as budgets instead: each slot holds at most `w` seconds
of `event` launches and one `overhang` (`lib/mission-optimizer/solver/SPEC.md`, section 11).

- It can refuse a plan the calendar accepts, such as two `overhang` launches in one slot
  that both go up in time. As a filter on edits it then misses an improvement.
- Without sleep, every plan it accepts can be flown: `event` launches first, then the
  `overhang`, all inside the window. With sleep that is not guaranteed, because `event`
  seconds count waking time and `w` counts the nights too.

## The fueling pad

The game has one fueling pad for all three slots. It fuels one ship at a time, for the
ship's total fuel over the pad's rate `R`: `f = actualFuel / R` seconds. Fueling the
next ship may start the moment the previous one launches. A fueled ship waits on the
pad until its slot is free. Fueling continues through the night, and only the launch
needs the player awake. The pad is empty at T+0.

C1 takes every launch of the plan in launch order (`calendar.ts`, `padRule`). The
first may go up no sooner than its `f` after T+0. Each later one may go up no sooner
than its `f` after the launch before it. Launches at the same instant are read longest
fueling first, the only order the pad could have served them in, if any.

The **start chain** is the run of launches from T+0 that the pad serves back to back:
the first at `f1`, the next at `f1 + f2`, and so on, with the pad never idle. The
player stays up for that chain, so its launches may go up asleep. Any other launch in
a night is a fault. Without a pad every `f` is 0 and the chain is the launches at T+0.

The rate comes from the arena's own table of outputs per tank level
(`PAD_EGGS_PER_MINUTE` in `instances.ts`), for example 9T eggs a minute at the 500T
tank and 3T at the 100T one. A plan's fuel fits its tank, so its total fueling is at
most a full tank's. That is 400 seconds at level 0 and 3333 seconds at levels 2 and 7.

The packer does not see the pad.

## Rules

- **Do not import the harness.** That covers `evaluate.ts`, `pack-feasibility.ts`,
  `invariants.ts`, `harness.ts`, `instances.ts`, `scorecard.ts`, `sleep.ts`,
  `capacity.ts` and `calendar.ts`. Writing your own copy of the objective or of a
  packing routine is fine. Sharing the harness's would make the grader and the
  candidate the same code.
- **Take no value import from `lib/mission-optimizer` or `tests/unit`.** `import type`
  is fine. The bare `lib` package (egg, ship and artifact enums and tables) is game
  data and stays available. Calling the shipped planner's LP, tangent grid or search
  would measure the shipped planner again. `tests/unit` is barred because
  `spec-helpers.ts` there calls `optimizeFull`.
- **Be deterministic.** The same problem must give the same allocation. Seed a
  stochastic method from the problem, never from a clock or a global. The harness
  caches plans by problem content, so you do not need to.
- **Read nothing outside `PlanProblem`**, such as the seed or the instance label. Do
  not mutate `problem`, because the checks in a sweep share its parts.

`independence.spec.ts` enforces the import rules. It allows one exception by name:
`solvers/highs/index.ts` may import `lib/mission-optimizer/solver/`, because it is a
shim around the shipped planner. Production calls the same `solveWith`, so the arena
measures the code users run. The spec also fails if `lib/mission-optimizer` or the
explorer's `src/lib` imports anything under `tests/`.

A candidate declares what it supports on its `ArenaSolver` entry (`contract.ts`):

| flag                   | without it, these are skipped                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `sleepAware`           | instances with a sleep window, and A10-sleep on every instance                            |
| `windowAware`          | instances with a 2x window, and A11-window on every instance                              |
| `windowWithSleepAware` | instances with both, A10-sleep on an instance with a window, A11-window on one with sleep |
| `padAware`             | instances with a fueling pad                                                              |

A skipped instance is not solved. It counts as neither clean nor failing and is left
out of quality, latency and the head-to-head. The scorecard lists what was skipped.

### Self-reporting

`reported` is optional and is never used as a score. Supplying it turns on
**C2-honesty** and **C3-joint-product**. A C2 failure means the planner steers by a
number that is not the objective.

## What the arena checks

Every invariant holds without knowing the optimum, so none needs a reference answer.
Probabilities are compared by the difference of their logs, in **nats**, because they span
many orders of magnitude: a four-target plan on a mediocre fleet lands near `1e-13`. A
drop from `1e-13` to `1e-14` counts the same 2.30 nats as one from `0.5` to `0.05`. The log
of zero is `-Infinity`. The figures compared are the judge's, except where C2 and C3 read
the reported ones.

**Contract, feasibility and honesty**

| id                 | asserts                                                                                                                                  | tolerance       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `C0-contract`      | One non-negative whole number per option, and a well-formed `reported`. A planner that throws on the unperturbed problem fails here too. | exact           |
| `C1-feasibility`   | The plan is feasible, as defined above.                                                                                                  | see Feasibility |
| `C1-inconclusive`  | The packer reached a verdict within its search nodes.                                                                                    |                 |
| `C2-honesty`       | The reported joint probability is the one the judge computes for the same allocation.                                                    | 1e-6            |
| `C3-joint-product` | The reported per-target factors multiply to the reported joint.                                                                          | 1e-9            |

**A: monotonicity.** Relaxing the problem must not lower the score, beyond 1e-6 nats.
A1, A2, A5 to A7 and A9 to A11 solve a series of problems, each looser than the one
before, and compare neighbors. A3, A4 and A8 compare each variation with the
unperturbed instance.

| id               | series or variation                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| `A1-fuel`        | Fuel times 1, 1.05, 1.1, 1.25, 1.5, 2.                                                                    |
| `A2-time`        | Horizon times 1, 1.05, 1.25, 1.5, 2.                                                                      |
| `A3-menu`        | Hiding any one ship must not beat the full menu.                                                          |
| `A4-inventory`   | Owning 25 of one ingredient, then 25 of every node that is not a target, must not lose to owning nothing. |
| `A5-effort`      | Effort levels from the longest launch period to the shortest.                                             |
| `A6-zerog`       | Zero-g research 0, 3, 6, 10 (mission capacity).                                                           |
| `A7-crafting`    | Crafting level 1, 2, 4, 8, 16, 29, 30.                                                                    |
| `A8-targets`     | Dropping any one target must not lower the score.                                                         |
| `A9-golden-eggs` | A golden egg cap of 0.25, 0.5, 1, 2 and 4 times what the plan's target crafts cost, then no cap.          |
| `A10-sleep`      | Sleep of 12, 10, 8, 6 and 4 hours, then none.                                                             |
| `A11-window`     | A 2x window of 0, 1 hour, 48 hours, 0.75 and 1.25 of the horizon, in increasing order.                    |

**B: invariance.** Restating the same problem must not move the score.

| id                | restatement                                           | tolerance |
| ----------------- | ----------------------------------------------------- | --------- |
| `B1-option-order` | Three shuffles of the menu.                           | 1e-9      |
| `B2-target-order` | The target list reversed.                             | 1e-9      |
| `B3-fuel-scale`   | Every fuel cost and the tank times 0.25, and times 4. | 1e-6      |
| `B5-determinism`  | Three fresh solves must return the same allocation.   | exact     |
| `B6-duplicate`    | A copy of one option appended to the menu.            | 1e-6      |

B3 scales by powers of two, which are exact in floating point, so a failure means
conditioning. There is no B4. The ids are written into result files, so new checks are
added and existing ones are never renumbered.

**M: cross-path**, for instances with two or more targets, to 1e-6 nats.

| id                | asserts                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `M1-solo-product` | The joint score does not exceed the product of the per-target optima.                                                                                           |
| `M2-projection`   | A solo solve of one target reaches at least what the joint plan reaches on that target.                                                                         |
| `M3-union`        | The joint score does not lose to the union of per-target plans solved on split budgets. One split is even. The other gives one target half and shares the rest. |

M3 matches options on ship, target, nights, charge and variant, so sleep and capacity
variants stay apart.

**D: local optimality** (deep tier only). No small edit to the plan improves it.

| id        | edits tried                                                                                                                                                                              | tolerance | budget       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------------ |
| `D1-2opt` | Remove 1 or 2 launches of one option, add 1 or 2 of another. Untargeted options are added only if the plan already flies them.                                                           | 1e-3      | 20,000 edits |
| `D2-4opt` | The same, then two such exchanges at once, each adding as many as it removes. Only 32 options are candidates for adding: the plan's own, then those that share a ship or target with it. | 5e-3      | 25,000 edits |

Each also reports `-inconclusive` when it spends its budget without finding an
improvement. That is no answer, not a pass.

## Running it

```sh
pnpm arena                                         # smoke: 4 instances, whole roster
ARENA=sweep pnpm arena                             # 40 instances, all checks but D
ARENA=deep pnpm arena                              # 40 instances, D1 and D2 as well
SOLVER=my-solver ARENA=sweep pnpm arena            # one roster entry
ARENA_SLEEP=8 ARENA=sweep pnpm arena               # an 8-hour sleep window on every instance
ARENA_WINDOW=inside ARENA=sweep pnpm arena         # a 48-hour 2x window on every instance
ARENA_SLEEP=8 ARENA_WAKE=12 ARENA=sweep pnpm arena # 12 hours awake at the start
ARENA_PAD=7 ARENA_SLEEP=8 ARENA=sweep pnpm arena   # the 500T tank and its fueling pad
ARENA_INSTANCES=80 ARENA_SEED_BASE=9000 ARENA=sweep pnpm arena
pnpm arena:check                                   # the independence spec only
```

| variable          | default                | meaning                                                       |
| ----------------- | ---------------------- | ------------------------------------------------------------- |
| `ARENA`           | `smoke`                | The tier. Setting it is also what makes the sweep run at all. |
| `ARENA_INSTANCES` | 4 smoke / 40 otherwise | Instance count.                                               |
| `ARENA_SEED_BASE` | 2000                   | First seed.                                                   |
| `SOLVER`          | whole roster           | Comma-separated roster ids to run.                            |
| `ARENA_SLEEP`     | no sleep               | Hours of sleep on every instance, or `draw`.                  |
| `ARENA_WINDOW`    | no window              | A regime on every instance, or `draw`.                        |
| `ARENA_WAKE`      | start at wake-up       | Hours since the player woke, at the plan's start.             |
| `ARENA_PAD`       | no pad                 | `tank`, or a tank level 0 to 7.                               |
| `ARENA_GATE`      | unset                  | `all` turns every violation into a failure.                   |

The sweep is opt-in because every tier takes minutes. `vitest.config.ts` leaves
`invariants.spec.ts` out when `ARENA` is unset, so `pnpm test` does not even load the
roster's wasm. The independence spec and the harness's own specs do run in `pnpm test`.

**Instances.** A seed fixes every field of an instance. `generateInstance` draws a
sleep window (0, 4, 6, 8, 10 or 12 hours) and a window regime last, so turning them on
moves no other field. `draw` uses each seed's own. The regimes, against the horizon
`H`:

| regime           | window                                                                             |
| ---------------- | ---------------------------------------------------------------------------------- |
| `none`           | none                                                                               |
| `inside`         | 48 hours                                                                           |
| `sliver`         | 1 hour, shorter than nearly every mission, so doubled launches are `overhang` ones |
| `straddle-under` | `max(1h, 0.75 H)`                                                                  |
| `straddle-over`  | `1.25 H`, which binds on nothing                                                   |

`ARENA_WAKE` and `ARENA_PAD` are not drawn. `ARENA_PAD=tank` gives each instance the pad
of its own tank. A level sets both the tank size and the pad on every instance. All
four variables combine. With no variable set, seeds
2000-2039 have about 60 to 300 options and 1 to 4 targets.

**Gating.** `C0-contract`, `C1-feasibility`, `C1-inconclusive` and any check that throws
(`<check>-threw`) fail the run. Every other violation is only reported, because the arena
measures how far a planner is from holding them. `C1-inconclusive` gates because the
node budget is meant to be large enough, and it has its own id so that a packer timeout
never reads as an infeasible plan. The shipped planner always returns a calendar, so it can
only see that id with a sleep window on.

### Reading the scorecard

- _Violations._ One line per invariant: how often it failed, on how many instances, and
  the worst finite change in nats. `p->0` counts scores that fell to zero and `0->p`
  scores that rose from it.
- _Solve latency._ Median, p90 and max of the unperturbed solves.
- _Layout._ With sleep or a pad, what the planner reported about laying out its plans
  (`layoutStats`), summed over all fresh solves: launches trimmed, doubled launches flown
  at 1x, and layout MILPs.
- _Planned and delivered._ Per unperturbed instance, log10 of the joint the planner
  computed before layout beside the joint the harness judged. The gap is how much the
  solver's rows promise beyond what real days fly
  (`lib/mission-optimizer/solver/SPEC.md`, section 14). The planned figure is the
  planner's own claim, and nothing gates on it.
- _Quality._ Mean log10 of the judged joint on the unperturbed instances. This is the only
  relative measure.
- _Head-to-head._ With more than one roster entry, log10 deltas against the first entry. A
  positive delta means the later entry found the better plan.

The sweep also writes `results/<solver-id>.json`. That folder is gitignored and every
sweep overwrites it.

**Cost.** Almost all of the time is solver runtime, and it depends heavily on machine
load. The four-instance smoke tier has measured 2 to 12 minutes with neither window, 4 to
6 with one, and 4 to 19 with both. The sweep scales with the instance count, and the deep
tier costs substantially more.

**Bench.** `tuning-bench.spec.ts` is not a test. It prints solve latency and judged
log10(joint) per instance per `maxNodes`, and one line of means per base. It honors the
`ARENA_*` instance variables.

```sh
BENCH=1 ARENA_WINDOW=inside BENCH_BASES=1200,3600 pnpm exec vitest run tests/arena/tuning-bench.spec.ts
```

| variable          | default                                     | meaning                            |
| ----------------- | ------------------------------------------- | ---------------------------------- |
| `BENCH`           | unset                                       | Setting it makes the bench run.    |
| `BENCH_BASES`     | half, once and twice the default `maxNodes` | Comma-separated `maxNodes` to try. |
| `BENCH_INSTANCES` | 8                                           | Instance count.                    |
| `BENCH_SEED_BASE` | 2000                                        | First seed.                        |

With sleep or a pad, a cell ends with `(planned t<trimmed> d<demoted>)`, where `planned` is
the log10 joint before layout. `BENCH_BASES=1200 BENCH_INSTANCES=40` compares plan quality over the
forty seeds that SPEC.md section 14 uses, in about two minutes a regime on a quiet
machine. The bench checks no invariants, so it can rule a node budget out on cost but
cannot justify one alone.

## Known noise

The same problem always gives the same plan, so a rerun repeats every violation. What
varies is which seeds show them and how large they are.

- **Small A and M violations are expected.** The shipped search stops at a node limit, so
  a tighter problem sometimes scores slightly better than a looser one. `OPTIMIZER.md`
  says what is known about the causes.
- **Severity swings about 3x between seed bases.** Treat a change of less than about 1.5x
  in one campaign as noise (SPEC.md section 7).
- **Sleep and the 2x window add more.** Trimming launches and flying doubled ones at 1x are
  not monotone (SPEC.md sections 10 and 13). They show mostly in A10-sleep and A11-window.
- **`C1-inconclusive` has occurred once in a recorded campaign**, on seed 2021 with sleep, a
  wake offset and a straddling window. The plan's calendar verified (SPEC.md section 17).
- **D and M3 can report moves no real day holds.** The packer that accepts them knows
  nothing of launch times or the pad.
- **Latency follows machine load.** Compare it only between runs on a quiet machine.

## The roster

`highs` is the shipped planner (`lib/mission-optimizer/solver/SPEC.md`). It declares all
four capabilities, so nothing is skipped for it.

To compare a proposed change with it, register the change as a second entry in
`registry.ts`. The harness runs both over the same instances and prints the
head-to-head. Remove the entry once the change ships or is rejected.
