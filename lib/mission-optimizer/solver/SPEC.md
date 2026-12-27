# The plan as a mixed-integer program

This is the reference for the planner in this directory. `optimizer-core.ts` calls `solveWith` (`solve.ts`) on a module
loaded by `loadHighs`. The arena calls the same pair through a shim, so users and the harness run one code path.
`tests/arena/ARENA.md` states the problem, and `../OPTIMIZER.md` is the overview.

**The judge** is `evaluator.ts`, this directory's own derivation of the objective. The arena has a separate evaluator,
which is named where it is meant.

The whole problem is one **mixed-integer linear program** (MILP): a linear program in which some columns, here the
mission counts, take only whole numbers. Its rows cover fuel, gems, packing and crafts. The craft variables live in the
**conservation polytope**, the feasible set under the ingredient rows. HiGHS solves a MILP by **branch-and-bound**: it
solves the **LP relaxation**, the same program without the integrality, and splits on a column that came back
fractional.

The objective's `log(1 - e^-s)` cannot be a linear row. It is **concave**, so every tangent line to it lies on or above
it. That allows **outer approximation**: each target's contribution is held under a family of **tangent cuts**, whose
lower **envelope** is a piecewise-linear over-estimate of the curve. A solve makes one scale LP per target (section 4)
and one MILP over a fixed grid of tangents. With more than one target, a few more MILPs refine the envelope (section 5).

Four more terms:

- A **vertex** is a corner of a feasible set, where a simplex optimum always sits.
- A **reduced cost** is the rate at which a column would improve the objective on entering the basis.
- **Presolve** shrinks a model by eliminating rows and columns it can prove redundant.
- **Frank-Wolfe** maximizes a concave objective over a polytope by repeatedly linearizing it and stepping toward the
  best vertex. The away-step variant in `evaluator.ts` may instead step back from a vertex already in the mix.

The measured figures here come from arena and oracle campaigns. The seed base, loot snapshot and HiGHS version behind
most of them were not recorded. Re-measure with `pnpm arena` before relying on one.

Code comments throughout `lib/mission-optimizer` cite these section numbers. Add sections; do not renumber.

## 1. Preprocessing

`buildModel` (`model.ts`) takes the downward closure of the targets and normalizes fuel and time to budgets of 1. It
drops options that cannot fit a slot or carry nothing useful, and merges exact duplicates into groups under a numeric
key. The result does not depend on the order of the inputs.

The key holds every number the model reads, nights (section 9), capacity variant (section 11), T+0 (section 17), fueling
seconds (section 18) and gem cost (section 19) included.

A group launches its **cheapest member**, `members[0]`: lowest gem cost, then fewest budgeted seconds, then lowest raw
duration, then lowest index. The group's seconds and cap are that member's, so the plan is optimized under the launch it
exports (SOL-25). Two raw costs an ulp apart can share a fraction and still floor to different caps.

Three malformed inputs must not be read as free:

- A craftable with no ingredient of positive quantity is not crafted. Nothing would bound its craft column, so the scale
  LP and the judge's craft LP would be unbounded (SOL-13). It is scored on its drops alone. Where another recipe lists
  it, only missions and stock supply it.
- Under a craft budget, a craftable whose unit price is missing, negative or non-finite is not crafted. An explicit
  price of 0 is a free craft.
- With per-egg fuel axes, an option that burns an egg the list does not name is dropped. An egg with no budget is one
  the player has none of.

### Dominance

`pruneDominated` drops a group when another can stand in for it launch for launch: no more fuel on any axis, gems or
seconds, and at least as much of every item the conservation rows read and of every target's legendary drops. Sections
9, 11, 17 and 18 add to the comparison. Each dropped group saves an integer column.

**Why it cannot cut off the optimum.** Take any point feasible for the full model. Move every launch of the dropped
group `i` onto its dominator `j`, _in the slot it already flew in_.

- The fuel row and every slot load only fall.
- Item supply and every `s_t` only rise, so the conservation rows gain slack and the tangent cuts on `z_t` relax.
- Crafts can stay where they were, so the price row is untouched and the objective does not fall.
- Only `order_k` can break. It is a symmetry break over interchangeable slots, so re-sorting the slots by load restores
  it.

So the pruned optimum is at least the full one. The pruned model is a restriction, so it is also no more.

This needs the _column bounds_ to say nothing the rows do not. `boundsFollowFromRows` therefore refuses a dominator
whose per-slot bound is the `UNBOUNDED_PER_SLOT` stand-in (section 2). Absorbing another group's launches could push
such a column past a cap no row implies.

The relation is strict on at least one axis, so it is a strict partial order, and every dropped group has a dominator
that itself survives. Dropped groups still count as dominators, so the survivors do not depend on the order of the walk
(arena B1 and B5).

## 2. Columns

Each group has one integer column for its total over the slots. Most rows do not care which slot a mission went into, so
they have one nonzero per group instead of three.

The per-slot columns belong to **duration classes**. The rows that read them depend only on numbers every group of a
class shares: seconds, nights, capacity variant, T+0 and fueling level. So a class shares `slots` integer columns, and a
`class_c` row ties the sum of its groups' totals to them. A group that `boundsFollowFromRows` refuses gets a class of
its own, since its cap belongs to it alone.

Crafts are continuous. The judge optimizes the craft split as an LP for whatever allocation it is handed, so integral
crafts would optimize a different objective from the one being graded.

Only the budgets cap a mission column. When no budget does, `UNBOUNDED_PER_SLOT` (1e6) and `UNBOUNDED_GROUP` (1e9) stand
in, because an unbounded integer column gives branch-and-bound nothing to branch on. `UNBOUNDED_PER_SLOT` is also a real
limit on a plan. Every plan carries a calendar that lists each launch (section 12), and fifty million launches run the
process out of memory.

`craftUpperBounds` bounds the craft columns by propagating intervals over the recipe. It gives every group the whole
tank and every slot, and every parent of a shared ingredient all of it. So it over-states supply and cannot cut off a
feasible point. Stating these bounds directly saves a double-digit percentage of solve time.

A craftable that section 1 leaves uncrafted has no craft column. Without an ingredient, nothing would bound one.

## 3. Rows

These are the names `milp.ts` gives at `Rows.begin`, there with the indices filled in (`slot_k0`, `cut_t0_3`). They
reach the LP text and the error that `Rows.end` throws.

| row                          | states                                                                               | section    |
| ---------------------------- | ------------------------------------------------------------------------------------ | ---------- |
| `class_c`                    | a class's group totals sum to its slot counts                                        | 2          |
| `cons_i`                     | what the crafts take of item `i`, net of what they make, is at most stock plus drops |            |
| `score_t`                    | `theta_t * sigma_t = Q_t * crafts of t + legendary drops of t`                       | 4          |
| `fuel_a`                     | launches fit the budget of fuel axis `a`                                             |            |
| `gem`                        | launches fit the total gem budget                                                    | 19         |
| `price`                      | crafts fit the golden egg budget                                                     |            |
| `slot_k`                     | slot `k`'s launches fit its seconds                                                  | 14, 18     |
| `night_k`                    | slot `k`'s launches fit its nights                                                   | 9          |
| `fit_k_q`                    | slot `k`'s launches fit its waking windows day by day                                | 10         |
| `window_k`, `overhang_k`     | slot `k`'s doubled launches fit the 2x window                                        | 11, 14, 18 |
| `windownight_k`, `windowfit` | the same under sleep, by nights and by days                                          | 14         |
| `start_k`                    | slot `k` launches at most once at T+0                                                | 17         |
| `padlevel_k_j`, `pad_window` | the fueling pad                                                                      | 18         |
| `order_k`                    | slot loads are non-increasing                                                        |            |
| `cut_t_j`                    | `z_t` lies under tangent `j` of target `t`                                           | 4, 5       |

`Rows.end` drops a row without entries, which is sound because every row here has 0 between its bounds. A feature whose
input is absent therefore leaves the matrix unchanged.

**`slot_k` states the packing constraint.** A plan that satisfies the model packs by construction. That is why the plan
is a MILP: a continuous relaxation bounds only the total volume, and a repair step would have to make the packing true
afterwards. `score_t` puts the craft split in the same matrix, so the solver trades a mission against a craft directly.

Slot rows are in raw seconds. HiGHS may violate a row by up to `mip_feasibility_tolerance`, which is absolute on row
activity. In a row normalized to 1, that would be a fraction of the whole horizon: milliseconds on a month-long plan at
the 1e-9 set here, and seconds at HiGHS's default of 1e-6. The arena's packer allows 1e-9 seconds (section 6).

`price` is written only under a craft budget. It reads the linear per-craft prices of `computeCraftUnitPrices`
(`../optimizer-cost.ts`), which over-state the bill, so a plan that satisfies the row is always affordable. The true
nonlinear cost keeps the solver from converging in reasonable time.

The judge's craft LP carries the same row. Without it, the judge would move the split onto crafts the plan cannot pay
for, which the arena reports as a C2-honesty failure. A capacity of exactly 0 also reaches the judge's `Q = Infinity`
shortcut. That shortcut argues that an infinitesimal craft costs infinitesimal inventory, which does not hold for an
empty purse.

`order_k` breaks the symmetry between slots. Without it every plan appears `slots!` times, and the search spends its
nodes finding the same one again.

### Row scaling, and the ingestion window

HiGHS discards any matrix entry at or below `small_matrix_value` (default 1e-9) while _reading_ a model. That silently
deletes a term, and a fuel row that loses its coefficients stops limiting fuel. The margin is small: the smallest
normalized fuel cost observed is 2e-8, and the arena's A1-fuel check halves it. At the other end, HiGHS _rejects_ a
model with an entry above `large_matrix_value` (default 1e15).

**Setting the option is not the fix.** The wasm build's `solve(text, options)` calls `Highs_readModel` first and applies
options after it, so `small_matrix_value`, `large_matrix_value` and `infinite_bound` do nothing.

So `Rows.end` scales, which leaves the feasible set unchanged:

- When a row's smallest entry is below `SAFE_COEFFICIENT = 1e-6`, a thousand times clear of the filter, the row is
  scaled up by `max(1, min(1/smallest, SAFE_LARGE_COEFFICIENT/largest))`.
- When its largest entry is above `SAFE_LARGE_COEFFICIENT = 1e12`, three decades under the reader's limit, it is scaled
  down by `min(1, max(SAFE_LARGE_COEFFICIENT/largest, SAFE_COEFFICIENT/smallest))`. This lets a price of 1e15 golden
  eggs a craft be written (SOL-11).

Each scale minds the other end of the window because the `score_t` rows reach both at once. `theta_t` runs down to about
1e-13 against a craft coefficient as large as `Q_CERTAIN_PROXY` (1e4), so normalizing the small side to 1 would put the
other above the reader's limit.

Tangent cuts are the only rows observed to leave the window. A cut's entries are `+1` on `z_t` and `-theta_t * g'(s_j)`
on `sigma_t`, at `s_j = theta_t * sigma_j`. Past `s ~ 400` the slope underflows, and no scale fits the row.
`buildOaMilp` therefore leaves out a slope under `FLAT_CUT_SLOPE = 1e-12`. Since `sigma <= 1`, that term is worth at
most 1e-12 nats, and the flat cut can sit under `g` by that much. That is the judge's own resolution
(`EXACT_PRECISION`), far below the grid's envelope error (section 5). A nat is a natural-log unit on the joint
probability, so 0.69 nats is a factor of two.

`Rows.end` throws `RowRangeError` on a row that is still outside `(1e-9, 1e15)` after scaling. Such a row comes from the
magnitudes of the inputs, for example a fuel axis of 1e21 against a mission that costs 1 (SOL-11). It is not a failed
solve, so `solveWith` catches exactly this class and tries the plans of section 5 that need no MILP. Every other error
propagates.

## 4. Scaling: why `sigma` and not `s`

Scores run down to `s ~ 1e-13`, and `g'(s) ~ 1/s`. Cuts written directly in `s` would carry slopes around 1e13, which
make the solve meaningless or stop HiGHS outright.

Every target is therefore measured in units of its own ceiling. `theta_t` is the largest score `t` can reach when every
other target is ignored and counts may be fractional (`scaleLps`). Then `sigma_t = s_t / theta_t` lies in `[0, 1]`, and
a tangent at `sigma = a` has slope at most about `1/a`. The largest slopes all fit section 3's window:

- about `1 / SIGMA_FLOOR = 100` on an ordinary grid;
- about `theta / DEEPEST_CUT_SCORE` on a saturated target's grid (section 15), 8e5 at `theta` 8193;
- about 1e12 at section 5's lowest refinement point.

`theta_t <= 0` means no allocation scores that target, so every plan has joint probability zero. A scale LP without a
finite optimum gives no `theta_t`, so `sigma_t` is undefined. In both cases no MILP is written, and section 5's fallback
runs.

There is no tangent at `sigma_t = 0`. When the model abandons a target outright, the deepest existing cut prices that
decision. So the grid's floor affects which plan wins, not only its accuracy.

### The scale LP's objective weight

The scale LP maximizes a _raw_ score, and raw scores run to 1e-7 and below. The simplex takes a column only when its
reduced cost clears `dual_feasibility_tolerance`, which is absolute. At that magnitude no reduced cost at the all-zero
vertex clears it. HiGHS then reports optimal at zero, with no warning, while a point three decades better is feasible.
That zero `theta` reads as "target unreachable" and returns an empty plan.

`SCALE_LP_OBJECTIVE = 1e9` lifts every reduced cost clear of the tolerance. Scaling an objective does not move its
argmax, and `theta` is read off the _column_. `dual_feasibility_tolerance` is also one order tighter than the default,
at 1e-8. At HiGHS's documented minimum of 1e-10 the simplex fails outright.

### Two constants that are not the judge's

`objective.ts` exports `gPrime`, clamped at 1e12 so that the judge's Frank-Wolfe linearizations stay finite. The cut
generator must **not** reuse it. At `s ~ 1e-13` the clamp is active at every tangent point, so every cut would have the
same slope and the approximation no curvature.

`Q = -log(1 - p)` is `+Infinity` when a craft is certain, and infinity cannot enter a matrix. `Q_CERTAIN_PROXY = 1e4` is
large enough that one craft saturates `g` to every bit of a double, and small enough to stay well inside the window. The
scale LPs and the MILP read the same constant, so a target is never measured against one value of certainty and ranked
against another. The judge sees the real infinity.

## 5. The pass

`solveWith` runs one MILP over the tangent grid, judges its plan and refines. When nothing was found, it falls back on
plans that need no MILP.

**The grid** is log-spaced in `sigma`. The thirteen decades that scores span live in `theta`, which the normalization
divides out. At `d` decades per cut the envelope error is `(d ln10)^2 / 8` nats: about 1.1e-3 for the default
`SIGMA_CUTS = 50` cuts down to `SIGMA_FLOOR = 1e-2`. The floor is a decade below any sigma measured, and a floor of 1e-5
spends most of the grid where no plan lands. Re-measure it for a materially different fleet or target mix.

**Refinement.** After each solve, a target whose envelope value `z_t` sits more than `REFINE_TOL = 1e-9` nats above `g`
at the incumbent's own `sigma_t` gets a tangent at that point. The MILP is then solved again, at most
`REFINE_ROUNDS = 4` times.

- Every incumbent is judged and the best is kept, so a round cannot make the answer worse.
- A round that adds no cut stops the loop. The envelope then prices its incumbent exactly, which makes it optimal for
  the true objective up to the MILP's own gap (Kelley's argument).
- A target the incumbent leaves unscored gets a tangent two decades below its lowest one so far, down to 1e-12.
- A point within a relative 1e-5 of one already cut is not added again.
- A single target skips the rounds. Its envelope is increasing in `sigma` under any grid, so a round cannot move the
  argmax.

With a sleep window or the fueling pad, the rounds stop once the envelope overstates the incumbent by at most
`REFINE_SLACK_LAID_OUT = 5e-3` nats summed over the targets. The layout then trims the MILP's plan (sections 10 and 18)
by more than that. Each round takes as long as the first solve: with three targets, sleep, a 2x window and the pad, four
rounds took a 14-second solve to 49 seconds and returned the same plan.

The gain comes from the tighter envelope, not from solving again. On instances with two near-certain targets (SOL-23),
placebo rounds that repeated an existing cut left gaps of 1.6e-6 to 5.1e-5 nats, and real rounds closed them below 1e-7.

**Fallback.** The search can leave no plan that launches anything: no usable `theta`, a row no scale can write, or an
incumbent that is empty or cannot be judged. `singleGroupPlans` then tries each group alone, flown as often as its
budgets and the slots allow, and keeps the best judged one. It runs even when the empty plan scores finitely on owned
inventory. With a 2x window, section 16's fallback replaces it.

**Every returned plan is judged,** so no number the envelope computes reaches a user. A plan that does not strictly beat
the empty plan is dropped, since a node-limited search can return an allocation that scores zero.

**The judge has two precisions.**

- `STEERING_PRECISION` (gap 1e-7, 600 iterations) runs for every choice between plans. Loosening it changes which plan
  users get.
- `EXACT_PRECISION` (1e-12, 2000) runs once on the returned plan under `report: true`, which the arena and the app both
  pass. The craft split on the card is the one it finds, so loosening it changes the figures printed beside the plan.
  When this run throws, the figures come from a steering run. When that throws too, the plan is returned without them
  (SOL-20b).

The away-step loop also ends when its line search cannot improve on the current point. That is what stops it when
`gPrime` is clamped for every target at once. The gradient is then constant, the vertex it points at never moves, and
the gap stays above any tolerance with nothing left to find.

## 6. Decode and certify

Group totals and slot columns round to whole numbers independently, so a fractional point can decode into totals that
its own slot columns do not pack (SOL-10). `fitsBudgets` re-checks the rounded counts:

- the fuel rows and the gem budget (the judge's `exceedsLaunchBudgets`);
- that each class's slot columns add up to its groups' totals and stay within the column's cap;
- per slot, the load, the nights, the `event` seconds and nights, the `overhang` launches and the T+0 launches.

It leaves out the fit rows, the window fit rows and the pad rows, since the layout, the pad stage and the verifier hold
a plan to what those state. It also leaves out the craft budget, which binds on the craft split and not on missions. The
judge re-solves that split under the same row (section 3).

`SLOT_TOL` is 1e-9 because that is the arena's own packing tolerance (`tests/arena/pack-feasibility.ts`), three decades
above the drift it absorbs. Do not loosen it: a looser value certifies plans the arena calls infeasible, a C1 hard
failure. `BUDGET_TOL` (`evaluator.ts`) is the same figure for a different reason. Fuel and gems are normalized to 1, so
there 1e-9 is _relative_ slack, justified only as float noise. If fuel ever becomes the constraint a plan is rejected
on, derive it again.

A failing incumbent is dropped and not repaired. The caller keeps the previous judged plan, at worst the empty one.

## 7. Budgets, and why they are counts

Every search budget is a **count**, never a number of seconds. Under a wall-clock limit the plan would depend on machine
load. The same inputs could then give a user two different plans, and the arena could not reproduce what it grades. For
the same reason `SOLVER_OPTIONS` pins `threads: 1`, `parallel: 'off'` and `random_seed: 0`, and nothing in this
directory reads a clock, a random source or the environment. `MIP_REL_GAP` is 1e-6, tight enough that the node limit
ends a hard search.

`normalizeProblem` (`types.ts`) settles which resource budgets exist. A budget is either absent, meaning no limit, or a
finite non-negative number.

- Anything else, such as an empty input field that arrives as NaN, normalizes to 0, which permits nothing. A caller who
  set a budget cannot use a plan that ignores it.
- A malformed `craftBudget` throws, because only a programming error can produce one.
- An _empty_ `fuelAxes` list is an empty tank, not an absent budget.
- Duplicate target ids are dropped. The objective is the probability of a legendary of every _distinct_ target.

`DEFAULT_TUNING` is `maxNodes: 1200`. It is a latency choice, since the mean joint of every tuning swept is within 0.005
log10. An ordinary production solve takes well under a second; one with sleep, a 2x window and the pad can take many
seconds. To tune it again:

- The same tuning's severity swings 3x across seed bases. **Treat any single-campaign delta under about 1.5x as noise.**
- `maxNodes: 0` returns probability zero on _every_ instance, even at `mip_heuristic_effort: 1.0`, because the root
  heuristics never find an incumbent.

## 8. The backend

`highs.ts` loads `highs` (lovasoa/highs-js), HiGHS compiled to WebAssembly for the browser. Its one entry point takes a
model in CPLEX LP format, so every solve writes the matrix to text and HiGHS parses it back. That is under 5% of an
expensive MILP.

`loadHighs` passes the wasm URL from `import wasmUrl from 'highs/runtime?url'`, so that Vite emits and fingerprints the
file. By default the Emscripten glue looks for `highs.wasm` beside itself, which fails inside a bundled worker.

Three properties of the text interface fail silently when missed:

- Options are applied _after_ the model is read, so nothing that governs reading takes effect (section 3).
- A solution is printed to about six significant digits, so an integer column of 1234567 comes back as 1234570, above
  its own bound. HiGHS's raw writer keeps every digit down to an absolute 1e-13, so `highs.ts` reads the raw text off
  stdout. It keeps the printed value below 1e-6, where raw is the coarser of the two.
- A solution's `Index` field is the column's position _in the LP file_, not the order the model built its columns in.
  Mapping through it reads the wrong columns, so columns are matched by name.

### Presolve, the retry, and failures

`SOLVER_OPTIONS.presolve` is `'off'`. Across arena instances that was 11-17% faster, with an identical joint probability
on every one. It also avoids a failure: with `mip_feasibility_tolerance` at 1e-9, HiGHS can throw "HiGHS error -1"
inside _presolve_ on a model it solves without it (ERGO-Code/HiGHS#1578). The other ways out do not hold up:

- `random_seed: 1` also clears the throw, which marks it as a numerical coincidence. Another seed would settle this
  instance and fail on a different one.
- A looser `mip_feasibility_tolerance` would weaken, on _every_ solve, the guard that keeps integer solutions on the
  arena packer's scale (section 3).
- `presolve_reduction_limit` and `presolve_rule_off` are not in this package's typings, and presolve's third value,
  `'choose'`, still throws.

**With presolve off HiGHS can throw the same way** on other models. Arena seed 2030, with a 2x window straddling the
horizon, throws on its plan MILP, at four times the node limit too, and solves with presolve on. So when HiGHS fails
outright, `solveWith` solves the same model once more with `SOLVER_RETRY_OPTIONS`, which turns presolve on. Each path
has been seen to survive the other's failure, and both are deterministic. Presolve only reformulates, so neither can
turn a wrong answer into one that looks right. Infeasible and unbounded are answers and are not retried.

**A second throw is an error, not an empty plan.** `solveWith` raises `SolverFailure`, which reaches `optimizeFull`'s
caller and is shown. An empty plan would record a failed solve as a successful answer of no launches (STA-13). There are
two exceptions. A refinement round that fails costs only the refinement, and with a 2x window section 16's plan is tried
first. A solve that stopped without a verdict, an incumbent or a throw is answered by section 5's fallback.

## 9. The night budget

A problem may carry `nightsPerSlot` `N`, the whole sleep windows each slot has, and its options `nights`, the sleep
windows each launch flies through. `timeCapacityPerSlot` and each option's `actualTime` then count waking seconds only.
The caller generates the variants, a daytime one and one per number of nights a launch can span (`sleepVariants` in
`../sleep.ts`, and the arena's own copy).

**Absent means 0**: every option with `nights > 0` is dropped, and the `night_k` rows have no entries. When it is
present:

- **Rows.** `night_k`, one per slot, holds the sum of `nights * n[c][k]` to at most `N`. Slots stay interchangeable, so
  `order_k` is still only a symmetry break.
- **Bounds.** An option that spends more nights than a slot has is dropped. A class's per-slot bound is the smaller of
  its time bound and `floor(N / nights)`. `boundsFollowFromRows` accepts any group that spends a night, because the
  night row bounds it. A short ship sent at bedtime charges zero waking seconds and one night, and could not stand in
  for anything otherwise.
- **Dominance.** A taker may not spend more nights than the group it stands in for, and spending fewer counts as strict.
  Otherwise an overnight variant, which charges fewer waking seconds, would prune its own daytime twin.

**Dominance and the fit rows.** Section 1's argument covers the slot, night and window rows. The per-day fit rows of
sections 10 and 14 need the right dominator. They charge a daytime taker `u^(q)(seconds / W) > 0` where they charge a
one-night given `nights - 1 = 0`, so moving a one-night launch onto it can break them. On a menu from `sleepVariants`
pruning still loses no optimum. A pruned overnight group is always also dominated by a kept group that spends a night,
which is charged at most what the given one is in every row:

1. Suppose a daytime group with `d` waking seconds dominates the given one. Its one-night variant charges
   `max(d - S, 0)` waking seconds, no more than `d`, and one night, no more than the given's, with the same fuel and
   drops. So that variant dominates the given group too.
2. Take a maximal group among the overnight dominators of the given one. If an overnight group pruned it, that group
   would dominate the given one as well. If a daytime group did, that group's one-night variant would. Either
   contradicts maximality, so it is kept.

On an arbitrary menu pruning may lose the optimum. The pruned model is still a restriction, so every plan it returns is
feasible.

**The night budget is a relaxation.** The slot row pools a slot's waking seconds across its days, but a daytime launch
has to fit inside one waking window. Every schedule that respects the sleep windows satisfies both rows, and not every
plan that satisfies them is a schedule. Section 10 makes the plan fit real days. The app never sets `nightsPerSlot`
without the `sleep` field that turns section 10 on.

## 10. Fit rows, layout, verifier and trim

`sleep` (`types.ts`) describes the player's day: `sleepSeconds` `S`, the wall-clock horizon `horizonSeconds` `H`, and
optionally `wakeOffsetSeconds` (section 17). With it, a plan gets fit rows, a layout on real days, and a trim of what
does not fit. `normalizeProblem` throws on an `S` outside `[0, 86400)`, since neither "no sleep" nor "no waking" is a
safe reading of a malformed window.

`daySchedule` (`days.ts`) derives one slot's days: `D = 86400`, the waking window `W = D - S`, `N` nights, `ceil(H / D)`
waking windows, and the waking seconds of a trailing partial day. A caller whose fields disagree gets the smallest day
any of them describes.

**Fit rows.** The slot row alone would plan 65 launches of 5.88 hours into 24 sixteen-hour days that hold 48. For each
distinct `q = min(floor(W / seconds + 1e-9), 96)` over the daytime classes with a duration, each slot gets a row
`fit_k<k>_q<q>`:

```
sum over daytime classes  u^(q)(seconds / W) * n[c][k]
  + sum over overnight classes  (nights - 1) * n[c][k]   <=  waking windows
```

`u^(q)` is Fekete and Schepers' dual feasible function: `x` where `(q + 1) x` is within 1e-9 of a whole number,
`floor((q + 1) x) / q` elsewhere. Daytime launches inside one window sum to at most 1 under it. A launch that spans `m`
nights flies straight through `m - 1` windows that no daytime launch can use. So the rows are valid inequalities: they
cut off no plan that fits real days. They add no columns. The scale LPs carry them too, which only tightens `theta`.

The rows do not close the gap. No single `q` catches a mix such as several mid-length launches that leave room for two
short ones, and the `m - 1` term leaves a one-night ship's waking hours to the slot row. The layout makes the plan fit;
the rows leave it less to trim.

**Layout** (`layOutSlot`, in `layout-slot.ts`). The MILP says how many launches of each class a slot flies, and the layout says when. It
treats each overnight launch as a **connector** between two days. The connector's
`flex = waking seconds - (nights - 1) W` splits into a **head**, flown before bed on the day it leaves, and a landing
after wake-up on the day it lands. The connectors cut the slot into **segments**, one waking window each, that hold the
daytime launches.

- _Checking a layout is exact._ Given the daytime seconds in each segment, `chainHeads` takes every head as large as its
  segment allows. A larger head only shortens the next landing, so one pass decides whether the layout stands.
- _The order of connectors is a heuristic_ (`connectorsOf`). Large and small flexes alternate, so that a long landing
  meets a short take-off. Another order may place more.
- _Placing the daytime launches._ When the greedy places every launch, the common case, it is optimal. Otherwise a small
  MILP maximizes the waking time placed (`layoutMilp`), limited to 1000 nodes (`LAYOUT_LIMITS`) and never by a timeout
  (section 7).
- _The margin._ HiGHS accepts an integer column within 1e-6 of a whole number, so a rounded layout can over-fill a day
  by hundredths of a second. Only when the exact check fails is the MILP solved again with one second off every segment.
  Applying the margin up front would forbid exact fits, such as sixteen one-hour High-effort launches in a sixteen-hour
  day.
- _Overnight ships that cannot stand together_ lose one at a time before anything else is placed. The judge chooses,
  among the drops that stand the rest up by themselves when there are any. Section 18 changes that choice under a
  fueling rate.

Daytime launches still left over get a second chance when the slot is re-timed (section 14).

**Verifier** (`slotFault`, `verify.ts`). It reads only launch times and block lengths, and knows nothing of how the
layout chose them. Every launch's time of day is at most `W`. Each launch goes up no sooner than the previous one plus
its **block**, `waking seconds + nights * S`, which covers the flight and the effort floor. The last block ends by `H`.
`VERIFY_TOL_SECONDS` is 1e-6 s, far above the float drift of summing a few hundred durations. The layout works to 1e-7
s, so it never reaches that edge.

**Trim.** Each launch the layout cannot place comes off the plan one at a time. The judge picks the group whose loss
leaves the highest `logJoint`. A slot the verifier rejects loses one more launch the same way and is laid out again. An
empty slot always verifies, so this ends. The plan is not re-solved under a tighter cap. **Trimming is not monotone**: a
relaxed problem can come back with a plan that trims worse than a tighter one's, and the arena's monotonicity checks see
that.

**Only verified plans are returned.** `emit` runs `assertVerified` on every plan. It checks each launch against the
option it names, each slot against the verifier, and the launches per option against the allocation. A failure throws.
Everything reported is computed from the trimmed counts.

**Result.** `PlanResult.calendar` lists each slot's launches in order, with launch times in seconds from the plan's
start. A group's launches are flown as its first member. `PlanResult.layoutStats` is diagnostic, and present with a
sleep window or a fueling rate. It counts the launches the layout trimmed and, with a 2x window, those it demoted
(section 13) and promoted (section 16).

## 11. The 2x capacity window

Egg, Inc. periodically doubles every ship's capacity for 48 hours. A mission is doubled when it _launches_ inside the
window; when it lands does not matter. A problem may carry `eventWindowSeconds` `E`, the seconds of window left. It is
always a prefix of the plan, starting at `t = 0`. **Absent means 0**: every doubled option is dropped, because no row
would hold one inside a window, and the window rows have no entries.

The caller generates the capacity variants (`capacityVariants` in `../capacity.ts`, and the arena's own copy). All three
are the same flight, with the same fuel, seconds, nights and gem cost: `normal` at 1x; `event` at 2x, when the launch is
no longer than `E`; and `overhang` at 2x, always.

**Rows.** Without a sleep window, per slot:

```
window_k     sum over event classes     seconds * n[c][k]  <=  E
overhang_k   sum over overhang classes            n[c][k]  <=  1
```

The pair is **exact, not a relaxation**, while a slot's launches go up back to back:

- Suppose `j` launches go up inside the window in some slot. The blocks of the first `j - 1` all end before the last one
  starts, so their seconds sum to at most `E`, and they are `event` columns. The `j`-th is the `overhang`. It spends no
  window seconds because nothing doubled follows it.
- Conversely, any assignment that satisfies both rows can be flown. The `event` launches go first, each starting before
  their total, which is at most `E`. The `overhang` goes up at that total. A launch at exactly `E` is admitted.

The `overhang` matters when three hours of window are left and the shortest mission is a day: no launch can be an
`event`, and one launch a slot is still doubled. `window_k` is in raw seconds for the slot row's reason (section 3).

When `E` is present:

- **Groups.** `variant` is part of the group key. An `event` and an `overhang` copy, identical in every other number,
  would otherwise merge and lose a row.
- **Dominance stays within a variant.** A doubled copy costs what its normal twin does and yields twice as much. Across
  variants it would prune the twin, and every launch would have to fly doubled. Within a variant section 1's argument
  holds: a shorter `event` only lowers `window_k`, and an `overhang` replaces an `overhang`.
- **Bounds.** An `event` option longer than `E` is dropped, and an `event` class's per-slot bound is the smaller of its
  time bound and `floor(E / seconds)`. An `overhang` class's is 1. `boundsFollowFromRows` accepts every `overhang`
  group, because `overhang_k` bounds it.

Under a sleep window launches wait for wake-up. Launch times are then not prefix sums of a slot's seconds, and the pair
is no longer exact. Sections 13 and 14 cover that case.

## 12. One timeline for every plan

Every plan `solveWith` returns carries a calendar, sleep window or not. `layoutStats` comes with it only under a sleep
window or a fueling rate (section 10).

**Without a sleep window the layout is exact and trims nothing.** The slot rows already certified the MILP's class
columns as an assignment. Each slot's launches go back to back from `t = 0`: `event` launches first, then the one
`overhang`, then the `normal` ones. By section 11's argument every doubled launch then goes up inside the window. With a
fueling rate, section 18's pad stage re-times the result and can trim.

**Balancing.** `order_k` only sorts the slots by load, so the MILP's split between them is arbitrary. Three 10-hour
launches on a 30-hour horizon can come back as one slot flying all three. So `layOutPlan` evens the slots out: `balance`
deals the launches again without a sleep window, and with one the busiest slot's last launch moves while that helps.
Every launch keeps its class and every slot its rules. Section 16's promotion runs after it, so the joint never falls.

**Verifier.** Without a sleep window the verifier gets `sleepSeconds` 0 and the slot as the horizon, so its rules reduce
to "back to back inside the slot". A slot without sleep that it rejects is a bug, so it throws and is not trimmed.

A problem that states nights without a `sleep` field gets the same back-to-back calendar in waking seconds, in which
nothing times its nights. The app never sends one.

**There is no second packer.** `optimizeFull` reads every plan's slot summaries off the calendar. A packer that repacked
a plan's totals could report an arrangement other than the one the MILP certified.

## 13. The 2x window with a sleep window

With both `E` and `sleep`, the 2x window is the prefix `[0, E]` of wall-clock time, nights included. The player is at
the start of a waking day at `t = 0`, unless the plan carries a wake offset (section 17).

The rule itself belongs to the verifier: a launch is doubled if and only if its `launchAt` is at most `E` (section 16),
and launches go up only while the player is awake. The MILP and the layout only have to find plans that keep it.

**Rows.** Write `lambda` for the last waking instant at or before `E` (`lastWakingInstant`). It is `E` itself when that
falls in a waking window, and the bedtime before it when it falls in a night. No launch goes up asleep, so a doubled
launch goes up at or before `lambda`. Section 14 states the rows that hold a slot's `event` launches to what lies before
`lambda`. `overhang_k` is unchanged.

_The labelling the window rows rest on._ Take one slot of any calendar the verifier passes.

1. Launch times in a slot only increase, so the doubled launches are a prefix `1..j`. Label `1..j-1` `event` and `j` the
   `overhang`.
2. Each block of `1..j-1` ends before the next launch starts, so these blocks are disjoint intervals inside
   `[0, launchAt_j]`. Launch `j` is doubled and goes up awake, so `launchAt_j <= lambda`.
3. The labels use only options on the menu. A block inside `[0, lambda]` has at most `E` waking seconds, which is the
   menu's condition for an `event` copy.

_What is relaxed._ The rows place no launch on a day, so a launch's wait for wake-up is free in them. Nothing in the
model proves that a doubled launch starts inside the window; the layout and the verifier do.

**Twins.** A doubled launch that misses the window has to fly at 1x, so each doubled group carries `twin`, the normal
group it is then flown as (`linkTwins`). The twin is the same flight at 1x, with equal fuel, gems, seconds and nights,
and exactly half of every drop. Doubling is exact in floating point, so this is an equality test.

- Dominance can prune the twin of a kept doubled group. The first kept normal group that dominates it then stands in. It
  uses no more seconds, nights, gems or fuel, so the timeline and every budget still hold, and it yields at least as
  much. One survives, since dominance is a strict partial order (section 1).
- No menu from `capacityVariants` reaches the stand-in, since whatever prunes a twin prunes its doubled copies too. The
  solver takes any menu, and `tests/unit/window-sleep.spec.ts` builds one that does.
- A menu without the normal copy gives `twin = -1`, and such a launch is trimmed instead of demoted.

**Layout: doubled first.** Section 10's order works against the window. It interleaves overnight ships by flex and sends
the longest daytime class into the earliest segment. So a slot that holds doubled launches is also laid out with them
first: doubled ships take the first nights, doubled daytime launches the earliest segments, and 1x launches go after the
last doubled ship while there is room. Where this order does not stand or places fewer seconds, section 10's is used.

_Early take-off._ A doubled ship may take off as soon as its segment's daytime launches are done, instead of waiting
until its flex before bedtime. Its head can then be the whole waking window. When the head exceeds the flex, the next
segment starts at the next wake-up with no landing, and the block still ends by that wake-up. A ship over `m` nights
goes up at `W - head` on its day, and `W - head + waking seconds + m S <= m D` when `head >= flex`.

**Demotion** (`settle`). A doubled launch that still starts after `E` is flown at the same `launchAt` as its twin, the
judge picking which group gives up its launch. A demotion changes yield and nothing about time, so the slot still
verifies. Launches of equal seconds and nights hold the slot identically, so `settle` first gives the doubled ones the
earliest of their times. A demoted launch still flies, so `layoutStats` counts it apart from the trimmed ones.

**The layout MILP is not told about the window.** A row that held doubled launches inside it would need a per-launch
choice between doubled and demoted. That choice has to be priced against waking time placed, and only the judge knows
the price. Without the choice, the row would turn demotions into trims, which is worse.

The order is a heuristic, and demotion, like trimming, is not monotone: a longer window or a shorter night can lay out
worse. The arena's A10-sleep and A11-window checks see that.

## 14. Window rows and judged layouts under sleep

With a sleep window the MILP can plan launches that no real day has room for. `layoutStats.plannedLogJoint` is the
judge's value of the plan handed to the layout, and the plan is judged again after trims and demotions. That plan is
usually the MILP's; when the search launched nothing it comes from `singleGroupPlans` (section 5). In section 16's
fallback it is the value from the solve without the window. The arena prints both figures. Three things keep the gap
between them small: the window rows, the layouts the judge chooses among, and re-timing.

**Canonical labels.** The validity arguments below take a real schedule: an option and a launch time per launch, each
going up awake after the one before it in its slot has landed. They label each launch with the variant for the nights it
physically flies through, `m*`.

- That variant is on the menu, since `m*` lies between `sleepVariants`' fewest and most nights.
- Its block, `waking + m* S`, ends no later than the first waking instant after the landing. So the labelled calendar
  verifies, and flies the same options at the same times with the same yields and doubling.
- A launch's **reach** is the interval from its launch to the first waking instant at or after its landing. Under this
  labelling a launch charges at most the waking seconds of its reach and exactly the nights inside it. Reaches in one
  slot do not overlap.

The rows of sections 9 and 10 are valid for schedules read this way. The rows below need it only of the event launches,
and an event launch is never a slot's last.

**Rows.** With `lambda` from section 13, `windowShape` (`days.ts`) derives three numbers. `N_E = floor(lambda / D)` is
the nights wholly before `lambda`. `A = lambda - N_E S` is the waking seconds before it. `P = lambda - N_E D` is the
part of the waking window it falls in, a whole window when the 2x window closes in a night. Per slot, with one
`windowfit` row per `q` among the event daytime classes:

```
window_k        sum over event classes  seconds * n[c][k]  <=  A
windownight_k   sum over event classes  nights  * n[c][k]  <=  N_E
windowfit_k_q   sum over event daytime classes  u^(q)(seconds / W) * n[c][k]
                  + sum over event overnight classes  (nights - 1) * n[c][k]
                  <=  N_E + min(1, floor((q + 1) P / W + 1e-9) / q)
```

A doubled class is also charged more in `slot_k`: the fewest waking seconds its block holds when it starts awake at or
before `lambda` (`leastWakingIn`), when that is more than its seconds. An overhang over three nights can charge 32
waking hours by its nights and still hold 40 when it has to go up within the first hour. The charge is rounded down by
`WINDOW_TOL`, a microsecond, so that float error never takes it past that least.

An event option that charges more than `A` or `N_E` is dropped, and an event class's per-slot bound is
`min(floor(A / seconds), floor(N_E / nights))`.

_Validity._ In a slot of a canonically labelled schedule, label the doubled launches `1..j` as in section 13.

- **`window_k` and `windownight_k`.** The event launches' reaches are disjoint and end by `launchAt_j <= lambda`. They
  hold no more waking seconds than `[0, lambda]` does, which is `A`, and no more nights than lie wholly before `lambda`,
  which is `N_E`.
- **`windowfit`, daytime launches.** An event daytime launch (`m* = 0`) goes up and lands inside one waking window
  before `lambda`: one of the `N_E` whole ones, or the part `P`. Launches inside one whole window sum to at most 1 under
  `u^(q)` (section 10). Launches that sum to at most `P / W` sum to at most `floor((q + 1) P / W) / q`, since
  `u^(q)(x) <= floor((q + 1) x) / q` for every `x`.
- **`windowfit`, overnight launches.** An event launch over `m*` nights flies straight through `m* - 1` whole windows
  before `lambda`, which no daytime launch can use.
- **The slot charge.** A doubled launch goes up awake at some `t <= lambda`. Its reach contains `[t, t + block]`, whose
  waking seconds are at least the least over every such `t`. The reaches are disjoint, so the slot row holds with the
  larger charge.

Without a sleep window `A` is `E`, `N_E` is 0, there is no fit row, and every charge is the seconds: section 11's
matrix. With sleep and no 2x window nothing is doubled: section 10's matrix.

_Still relaxed._ The rows pool the window's waking seconds, and the fit rows see one length at a time. The overhang's
charge does not know that the event launches before it push its start later, and so push more waking time into its
block.

**Layouts, chosen by the judge.** One order is not enough for a slot that holds a doubled launch. Section 13's layout
can fall back to section 10's, and the layout MILP maximizes seconds, so either can push doubled launches out of the
window to fit 1x ones. With 8 hours of sleep and a 48-hour window, section 13's layout alone delivered 0.096 log10 less
than the choice below with folds and re-timing.

So such a slot is laid out several ways (`ATTEMPTS`):

1. in section 13's order;
2. in the same order with no 1x daytime launch before the last doubled ship (`strict`), and the doubled launches pinned,
   so that seconds cannot buy a 1x launch with a doubled one;
3. in section 10's order.

Each is tried again with folds where it had a ship to fold, and section 17 adds two attempts under a wake offset. Every
attempt runs to the end from the same counts, trims and demotions included, and the judge keeps the best plan.

The first attempt's layout MILPs get 1000 nodes and every other attempt's get 200 (`ALTERNATIVE_LAYOUT_LIMITS`). A
layout MILP that cannot place everything usually runs to its limit, so at 1000 the extra attempts would take most of the
layout time. In the regimes measured, the lower limit moves the mean joint by at most 0.0005 log10. Solving the best
attempts again at the full limit gives back most of the time saved. Presolve on, a looser gap, and caching identical
layout MILPs save almost nothing.

**Folds** (`foldConnectors`). A doubled ship can take off so early that it lands in a waking window a night before its
class says, which happens when `head >= flex + S`. The segments would leave the rest of that landing day unused. A fold
times the ship as flying one night fewer, followed by a night with nothing in the air. The block ends exactly at the
landing, so the timeline verifies as it is. The calendar keeps the class's own option and nights.

**Re-timing** (`compact`). The segments keep each daytime launch inside one waking window, though sleep forbids only
launching. Two 10.8-hour launches fit a sixteen-hour day where the segments fit one, because the second can go up before
bedtime and land in the night. So when the segments leave daytime launches unplaced, the slot is re-timed in the same
order, each launch at the first waking instant the block before it leaves. What was left over goes on the end while it
still ends by `H`.

- By induction no launch goes up later than it did, so the timeline still verifies. Earliest start is optimal for a
  fixed order.
- The re-timed slot is kept only when it places a launch more.

A calendar can therefore show a launch that lands earlier than its class's nights say, or a daytime launch that lands in
the night. The verifier and the arena's checker read blocks, not flights, and accept both.

**Known limit.** A ship cannot be laid out flying through one night more than its class says, the mirror of a fold. Seed
2001 with 8 hours of sleep and a 48-hour window wants one.

**The forty-seed list.** Changes to the rows or the layout are measured on seeds 2000-2039, one solve per seed, judged
by the harness: `tests/arena/tuning-bench.spec.ts` with `BENCH_BASES=1200 BENCH_INSTANCES=40`. Seed 2036 scores 0 in
every regime because its targets have no ceiling, so means are over 39 seeds. With sleep and a 2x window, a mean gap
between plan and delivery of 0.01 to 0.02 log10 is normal.

## 15. A saturated target's grid

When thousands of short launches fit a slot, a target's ceiling `theta` can put the whole grid of section 5 where
`log(1 - e^-s)` is flat. With 10- and 40-second ships over three days, `theta` can be about 8193. The grid's floor at
sigma 1e-2 is then a score of 82, where `g` is 0 to every bit of a double, and every cut is flat. The deepest one prices
abandoning the target (section 4) at nothing, so the empty plan is the MILP's true optimum. More nodes do not help.

`extendedGrid` (`milp.ts`) continues such a target's grid below its floor, at the grid's own spacing. It stops at a
score of `DEEPEST_CUT_SCORE = 1e-2`, where abandoning the target costs about 5.6 nats. It applies only when the floor
lies past a score of `FLAT_FLOOR_SCORE = 4`, where the deepest cut prices abandoning at under a tenth of a nat. Every
target whose ceiling is at most `4 / 1e-2 = 400` keeps its grid. The added cuts are ordinary tangents, so the envelope
still over-estimates `g`.

## 16. Doubled if and only if inside the window

The game doubles every launch that goes up inside the window, whatever the plan says. So a launch is doubled **if and
only if** its `launchAt` is at most `E`. `settle` demotes a doubled launch that misses the window (section 13), and
`promote` doubles a 1x launch that makes it. The MILP does not do the second by itself, because it is indifferent
between the two whenever the objective saturates.

**Promotion** (`promote`). It runs on every slot once its launch times are known, and labels the launches inside the
window canonically: the last one is the slot's `overhang`, and the earlier ones are `event` launches.

- The labels are always available. Each earlier launch ends before the last one goes up, which is at most `E`, so each
  has an `event` copy on a menu from `capacityVariants`. The last always has an `overhang` copy.
- A 1x launch is flown as its group's `copy` of that variant (`linkCopies`, the reverse of `twin`). Only a launch the
  menu itself could have doubled there is promoted.
- Launch times do not move, so the slot still verifies.
- **The joint cannot fall.** Promotion moves a launch onto the same flight at twice every drop, or onto a group that
  dominates that flight. More supply at no more fuel or gems never lowers the judge's optimum.

**When the model has no copy.** The menu can hold a doubled copy that the model has lost:

- _Dominance pruned it._ On a menu from `capacityVariants` this happens only when the dominator's normal twin has
  columns the rows do not bound, as for a zero-second daytime launch. Otherwise that twin prunes the group itself too.
- _Preprocessing dropped it._ Under sleep, an `event` copy that charges more than the window holds is dropped (section
  14). A launch needs that copy only when the calendar flies it through fewer nights than its variant counts.

`copy` then names the first kept group of that variant that dominates the lost copy. Its block is no longer, so the slot
still verifies. With no such group, the launch is flown as a group of its class that the menu could not have doubled
there. When there is none, it is trimmed.

**The verifier.** `slotFault` calls a 1x launch inside the window a fault when the menu holds a doubled copy for its
place: an `overhang` for the slot's last launch at or before `E`, an `event` for an earlier one. `doubledCopiesOnMenu`
finds those copies on the menu by their numbers, never in the model, so a copy the model lost cannot hide a fault. A 1x
launch is held to this only when it is more than a microsecond before `E`. A doubled one is admitted up to a microsecond
past it, so no launch at the edge has to be both.

**The fallback without the window** (`withoutWindow`). A problem with a 2x window can come back empty for want of a plan
from the MILP. `solveWith` then solves it again without the window and flies that calendar under it, promoting what goes
up inside. The window leaves the `normal` options as they were, except the T+0 ones of a plan that starts in the night,
which it drops (section 17). So a calendar with none of those is a plan of the original problem, and promotion only
raises its joint. Two kinds of calendar do not get that far:

- One with a `normal` T+0 launch. The model has no group for its option, so `withoutWindow` returns null and the solve
  returns the empty plan.
- One whose start chain (section 18) sends a launch after bedtime, as the pad can when a plan starts at bedtime or just
  before it. `flyGiven` checks each slot without the chain, reads that launch as sent while the player sleeps, and
  throws.

## 17. A plan that starts after wake-up

A plan may start `x = SleepWindow.wakeOffsetSeconds` after the player last woke, and the player keeps their regular
schedule. Write `r = t + x` for time on that regular day: its wake-ups are at `r = k D`, its waking windows are
`[k D, k D + W]`, and its nights are `[k D + W, (k + 1) D]`. The plan runs over `[x, x + H]` in `r`.

- **The awake case, `0 <= x <= W`.** The player is awake at `t = 0` with `W - x` of the first waking window left. Every
  later day is a whole one.
- **The night case, `W < x < D`.** The player is up at `t = 0` only to launch, and each slot may send one ship at that
  instant. They then sleep the `F = D - x` left until the regular wake-up.
- **`x = 0`, or absent,** is the problem of sections 10 to 16. `normalizeProblem` leaves the field absent at 0 and
  throws outside `[0, D)`.
- **The 2x window** still opens at `t = 0` and closes at `t = E`, which is `[x, x + E]` in `r`.
- **Without a sleep window** there is no day, and the offset is ignored.

### The awake case

**Shift into the regular day.** Every piece of day arithmetic in this directory is periodic from a wake-up at 0. So the
solver times each slot on the regular day, as a slot of horizon `H + x` whose first `x` seconds are a fixed **busy
block**: a daytime item of `x` waking seconds at `r = 0`, worth nothing. The day functions and the validity arguments of
sections 10 and 14 then hold with one more item. A schedule with a first window of `W - x` would need a special case for
day 0 in every one of them.

- **Capacity** (`sleepCapacity` in `../sleep.ts`). The waking seconds of `[x, x + H]` are those of `[0, x + H]` less
  `x`. The whole nights are the ones that end by `x + H`, `floor((x + H) / D)`, since none starts before `x <= W`. A
  variant's charge depends only on `W` and `S`, so `sleepVariants` does not read `x`.
- **Fit rows.** Every fit row and window fit row has the busy block as an item in the first waking window, so its
  right-hand side loses `u^(q)(x / W)`. That is valid by the rows' own argument.
- **Window rows.** The 2x window closes at `r = x + E` (`windowShape(E, W, x)`). Its waking seconds `A` are the plan's,
  after the busy block. `P` still counts the busy block when the window closes on the first day, as the fit row's
  argument does. A doubled launch goes up awake in `[x, lambda]`, so `leastWakingIn` takes `x` as its earliest start.
- **Clocks.** The layout works in `r`. The calendar and the verifier work in the plan's own seconds, and only the time
  of day is read at `t + x`. `planAt` makes the conversion once, so the layout and the verifier compare the same float
  against the window.

**At `x = 0` nothing changes, bit for bit.** Adding or taking away `x` is then an IEEE identity, and everything else in
this section is guarded. `tests/unit/wake-offset.spec.ts` holds the model, the matrix and the solved plan to that.

The short first window defeats three of the layout's habits, so with an offset it has three more:

- **More connector orders** (`standingConnectors`). The busy block acts like a landing of `x` into the first segment, which
  calls for a short take-off, but the usual order puts the largest flex first. A slot of long overnight ships that does
  fit can then fail to stand and lose ship after ship. So two orders that start from the smallest flex are tried when
  the usual one does not stand.
- **Leftovers at the front.** A daytime launch that no segment could place may still go up at the plan's start and fly
  on into the night. Re-timing alone only appends, so leftovers are tried at the front first. A 1x launch goes there
  only on a slot without a doubled launch, which it would push out of the 2x window.
- **Doubled launches regrouped at the front** (`regroup`). The short first segment can put a doubled overnight ship
  behind launches it should precede. So a slot with a doubled launch and an offset, awake or in the night, has two more
  attempts for the judge, re-timed with the doubled launches first. Seeds 2007 and 2030 lose about 0.4 and 0.9 log10
  without them. They have not been tried at `x = 0`.

### The night case

Until `t = F` the only instant a launch can go up is `t = 0`. From `t = F` on, the plan starts at a wake-up over the
horizon `H - F`, which sections 10 to 16 solve. So the solver times everything after `F` on the regular day from that
wake-up (`firstNightSeconds = F`, no busy block). What is new is the launch at `t = 0`.

Do not read an `x` past `W` as `W`. The waking windows of that clamped day run `x - W` late, so launches near its
bedtime fall in the real night. Planned that way, 34 to 37 of 40 plans in each regime failed the arena's calendar.

**T+0 variants.** The menu holds each option once more as a T+0 variant (`startVariants` in `../sleep.ts`, and the
arena's own copy).

- `atStartSeconds` is `d`, the option's whole charge, effort floor included. The launch holds its slot from `t = 0` to
  its landing at `t = d`, which must be inside the horizon. The verifier reads the block as exactly that.
- On the regular day from the first wake-up, its slot is next usable at `R`, the first waking instant at or after its
  landing: `max(0, d - F)` after the wake-up, rounded up to a wake-up when it lands in a night. Its `actualTime` is the
  waking seconds before `min(R, H - F)`. Its `nights` are the whole nights before that point that the slot's budget
  counts, and a night the horizon cuts is not part of the budget.

The ordinary variants would under-charge such a launch. They charge `m` whole nights of `S`, and it flies through a
first night of only `F < S`. A variant would keep its waking charge, `max(d - m S, (m - 1) W)`, where the launch needs
`d - F - (m - 1) S`, which is more. A launch at `t = 0` has a fixed start, so what it takes from its slot is determined,
and the T+0 charges are exact. So each option has one T+0 variant. One per night count would let the MILP pick a cheaper
count than the launch can fly.

Every other row treats a T+0 launch as one of those numbers that starts at the first wake-up, which is when the slot
sees it. That makes it a valid item in the fit rows and the window rows.

**In the model:**

- T+0 groups are keyed apart (`Group.atStart`). Dominance, twins and copies stay within T+0 or within the rest, since a
  T+0 launch spends the start row.
- `start_k`, `sum over T+0 classes n[c][k] <= 1`, allows one launch at `t = 0` a slot, since a slot flies one block at a
  time and no ship has a zero charge.
- A T+0 launch is charged its own seconds in `slot_k`, since its start is known (`slotCharge`).
- T+0 options are dropped when the plan does not start in the night, and when the charge is past the horizon.
- The 2x window closes at `E - F` on the regular day. A T+0 launch always goes up inside it and every option has an
  `overhang` copy, so a 1x T+0 launch would be a fault (section 16). The T+0 `normal` options are therefore dropped
  under a window. Otherwise the MILP plans a 1x T+0 launch ahead of doubled ones that cannot all start inside the
  window.
- When `E < F` the window closes before the first wake-up. Only T+0 launches go up inside it, each its slot's last
  doubled launch, so every other doubled option is dropped, and so is every T+0 `event` copy.

**In the layout,** the rest of a slot with a T+0 launch is laid out from `R` (`layOutAroundStart`). `R`'s whole days are
gone, and the waking seconds of its day are a busy block, as in the awake case. The launch's block ends at the latest
landing of its class's groups.

**The verifier** admits a launch at exactly `t = 0`, to a microsecond, while the player is in the night, and no other
launch in that night. A T+0 variant may go up only there. Any other option may go up there too, with its usual block,
which is longer than its flight. With the fueling pad, `t = 0` becomes the start chain (section 18).

**What is normal.** With 8 hours of sleep, the mean joint of the forty-seed list was within 0.025 log10 of `x = 0` at
every offset measured. The night case takes 1.2 to 1.7 times as long, because the T+0 variants make the main MILP's menu
a third larger.

## 18. The fueling pad

The game has one fueling pad for all three slots. A launch is fueled on it for `f = actualFuel / R` seconds.
`actualFuel` is the option's eggs of every type but Humility, which is free on the Path of Virtue. `R` is the output of
the player's tank level (`../fueling.ts`), which is not proportional to the tank: a full tank takes from 400 seconds at
level 0 to 3333 seconds at levels 2 and 7. A plan's fuel fits its tank, so all its fueling together takes at most that.

- One ship fuels at a time, and egg types do not fuel side by side. A doubled launch fuels as long as its 1x twin.
- Fueling the next ship may start the moment the one before it launches, even while every slot is still flying. A fueled
  ship waits on the pad until its slot is free.
- Fueling runs unattended, the night included. Only the launch needs the player awake.
- The pad is empty at T+0.

So over every launch of the plan in launch order, `L_1 >= f_1` and `L_i >= L_{i-1} + f_i`, on top of every rule of
sections 10 to 17. Against horizons of days the pad matters only where launches meet: at T+0, at a wake-up, at the 2x
window's close, and where ships land together.

**Input.** `PlanProblem.fuelingRate`, in eggs a second. **Absent means instant fueling**: there is no pad level, column
or row, and the pad stage does not run. `normalizeProblem` throws on a rate that is not a positive finite number, since
neither "never" nor "instantly" is a safe reading.

**The exact rule** (`padFault` and `startChain`, `verify.ts`). The pad's order is launch order. Launches at one instant
are read longest fueling first, the one order the pad could have served them in if any can.

The **start chain** is the launches from the start that went up back to back on the pad, at `f_1`, `f_1 + f_2`, and so
on, with the pad never idle. The player stays up for exactly that chain. It generalizes section 17's launch at `t = 0`:
a launch in the chain is admitted asleep, and a T+0 variant goes up only in it, in the night the plan starts in.

_Assumption._ The chain is admitted at any wake offset, not only past bedtime. Otherwise a plan that starts at bedtime
(`x = W`) would wait eight hours for want of a few minutes of fueling, while one that starts a second later would launch
at once.

### The pad stage

The layout places launches as if fueling took no time. `schedulePad` (`pad.ts`, called from `layout-pad.ts`) then re-times the whole calendar. Each
slot keeps its order. Each launch goes up at the first instant when its slot is free, the pad has fueled it and the
player is awake, or in the start chain. So the times keep the pad rule, the sleep rule and every slot's blocks by
construction.

What the pad pushes too late has to be repaired:

- **Which slot fuels next** is decided by each launch's **latest start**: the latest it can go up with the rest of its
  slot still ending by the horizon and its doubled launches still inside the window. This is exact for a fixed order
  within the slot.
- **A launch past its latest start** costs its slot one launch, the judge choosing which. Left alone, a bedtime launch
  carried past bedtime takes the rest of the slot a night later.
- **The 2x window** is settled again at the new times. A doubled launch carried past the close is flown as its twin, and
  a 1x launch brought inside is flown doubled, as in sections 13 and 16.
- **Each slot's fastest-fueling launch may go first**, because the MILP charges a slot only its fastest first launch.

No local rule tells which repair is better. A drop anywhere in the slot can let the rest slide a day and lose its
nights, and a drop nearby can cost a launch that a slide would not have. Moving the fastest launch first can cost an
overnight ship its morning. Each has cost single seeds 1 to 2 log10. So the stage runs four times from the same start,
with and without the move and under each repair order, and the judge keeps the best plan.

Rounds are bounded by the plan's launches plus its slots. A fault left after them (none has been seen) drops the first
launch the verifier rejects, which never breaks the pad rule for the rest.

**An early close for the layout.** With sleep, the layout works to a 2x window that closes early by
`Model.eventWindowPadReserve`, and the pad stage keeps the real close. A 48-hour window from a wake-up closes at a
wake-up, and the layout, left alone, sends every slot's last doubled launch there. Only one of them can go; the others
go up a fueling later, demoted.

**A slot's overnight drops.** Section 10 prefers the one drop that stands a slot's overnight ships up by itself. That
ship can be the plan's most valuable (3.15 nats on seed 2037 with the 100T tank). So with a fueling rate the judge
weighs that drop against dropping ships one at a time until the chain stands.

### The pad in the MILP

The rows (`milp.ts`, `model.ts`) are exact where they can be and hold a reserve where they cannot.

_Valid, cutting off no plan the pad allows:_

- `pad_window`: the fuelings of all doubled launches sum to at most the 2x window. Every doubled launch goes up by the
  close, and the pad fuels them one at a time from an empty pad.
- _The first launch's fueling._ A slot's first launch goes up no sooner than its own fueling after T+0. The waking
  seconds before then are in no launch's reach, so `slot_k` and `window_k` lose them. Each class has a **level**, its
  shortest fueling rounded down to a power of 16 seconds, and 0 under `PAD_LEVEL_FLOOR = 2^-10` seconds. That keeps the
  levels few and the loss a lower bound. Classes are keyed by level.
- `padlevel_k_j`: each slot's right-hand side loses the top level. One binary per slot and level past the first gives
  back the step down to the next lower level. It may be 1 only when the slot flies a class that can go first at that
  lower level or under it.
- With a 2x window a slot's first launch is inside it and so doubled (section 16). So a class can go first only if it is
  doubled or lacks one of its doubled copies. The loss is then capped at the window's waking seconds, which a slot with
  no doubled launch spends before its first launch.
- A level is at most the slot's capacity and, with sleep, at most what is left of the first waking window. It is 0 when
  the plan starts in the night, since the first launches then go up in that night.
- Without sleep, an option whose fueling and flight together are longer than the slot is dropped.
- Groups are keyed and dominated by fueling too, so dominance never moves a launch onto a longer fueling.

_Reservations, conservative and not valid inequalities:_

- `window_k` charges each doubled launch its own level on top of its seconds, for the wait at an instant when every slot
  launches.
- With sleep, the window's shape is read as closing early by `windowPadReserve`, which moves a close on a wake-up to the
  bedtime before it. The reserve is the shortest doubled fueling on the menu, passing over those under
  `PAD_LEVEL_FLOOR`, and at most a quarter of the window.

_Not modeled:_ which slot goes first. The second and third slots to launch at one instant wait for the fuelings before
theirs. Where that wait meets a slot filled to a deadline, the pad stage trims or demotes. Ordering binaries per slot
have not been tried; the level binaries already cost the MILP time.

**Effort floors and whole-day horizons.** Low and Medium effort charge every launch at least a day or half a day, so a
horizon of whole days fills a slot exactly. The first launch waits for its fueling, however short, so every such slot
loses its last launch, and a Low-effort plan over one day can fly nothing. A slot whose first ship burns only Humility
eggs (Chicken One, Chicken Nine or Chicken Heavy) keeps its last launch. This follows from holding the last block,
effort floor included, to the horizon.

**What is normal.** On the forty-seed list, the mean gap between plan and delivery was 0.019 log10 with the 500T tank
and 0.029 with the 100T one. A solve took 1.0 to 1.7 times as long as without the pad.

## 19. The total gem budget

`PlanProblem.gemBudget` caps what **every launch of the plan costs, summed**: `Σ count × cost ≤ gemBudget`. It is not a
ceiling on any one ship's price.

It follows section 7's rule: absent means no limit, and NaN, a negative value and `Infinity` all normalize to 0, which
permits only free launches. With a budget present, an option whose `cost` is not a finite non-negative number is
dropped.

Twins, copies and dominance all compare the cost. So a launch the layout moves onto another group (sections 13 and 16)
never costs more than the one it replaces.

The budget is held in four places:

- The MILP's `gem` row, normalized like fuel: one launch of a group draws `cost / gemBudget` of a budget of 1.
- `fitsBudgets`, on the rounded counts.
- The judge, which scores an allocation over it at `-Infinity`. That keeps every choice the layout makes by that judge
  inside it.
- `assertVerified`, which adds up the options' own prices before a plan leaves.

**The row and the ingestion window.** The game's ships cost from 1e10 to 4e38 gems. One row that holds both ends spans
28 decades, against the 24 HiGHS reads (section 3), so an ordinary fleet would throw `RowRangeError`. But a ship that
much cheaper than the budget cannot spend a visible part of it. `gemCoefficients` therefore writes as free the cheapest
groups that, all flown to their caps, draw at most `NEGLIGIBLE_GEM_LOAD = 1e-12` of the budget between them. That is a
thousandth of `BUDGET_TOL`, the tolerance the plan is then held to with every ship counted. What is left spans some 18
decades for a plan of a thousand launches a slot, which scaling fits.

The row is left out when every group flown to its column cap still fits (`gemCapIsSlack`), since it then bounds nothing.
