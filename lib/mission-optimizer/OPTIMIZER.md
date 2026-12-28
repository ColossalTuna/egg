# The Path of Virtue mission optimizer

Given the player's ships and stock, a fuel budget, a time horizon per slot and optional budgets for gems and golden
eggs, the optimizer picks whole-number counts of each launch option. The plan it picks maximizes the chance of ending up
with a legendary of **every** artifact the player selected. The artifact explorer and the ascension planner share it.

`solver/SPEC.md` is the reference for the solver itself. This file covers everything around it.

## Pipeline

1. On the main thread, the page builds the recipe DAG (`buildRecipeDag`) and the menu of launch options (`launchMenu`),
   and `buildOptimizerRequest` (`optimizer-request.ts`) puts them in a request with the owned stock and the budgets.
2. `useOptimizerSolve.ts` decides when to solve. `optimizer-client.ts` posts the request to the worker
   (`optimizer.worker.ts`), which calls `optimizeFull` (`optimizer-core.ts`).
3. `optimizeFull` turns sleep, the hours since waking and the 2x event into budgets and launch variants, normalizes the
   problem, drops options that cannot fit, and calls `solveWith` (`solver/solve.ts`).
4. The solver returns the count of each option, the split of the crafts, and a calendar that times every launch.
   `optimizeFull` reads the slots off the calendar and computes each target's probability.
5. Back on the main thread, `useOptimizerSolve` drops an answer whose inputs have changed. For any other,
   `finalizeSolutions` (`index.ts`) sorts the launches by ship and adds the expected drops, and the app gets every
   solution of the answer. `optimizer-views.ts`, `optimizer-tree.ts` and `optimizer-cost.ts` derive what the card shows.
6. In the ascension planner (`wasmegg/ascension-planner/src/lib`), `humilityOptimizer.ts` reads the Humility visit and
   its budgets from the plan, and `humilityOptimizerEngine.ts` builds the request and turns the solution into launches
   to stage.

## The objective

Each selected target `T` has a score linear in the crafts the plan supports:

$$
score(T) = Q_T \cdot crafts_T + \lambda_T
$$

- $crafts_T$ is how many copies of `T` the player's inventory and the expected drops of the selected missions support
  crafting. It is 0 for a leaf target, which has no recipe.
- $\lambda_T$ is `T`'s expected number of direct legendary drops.
- $Q_T = -\log(1 - p_{CraftLegendary_T})$ is what one craft is worth.

The search maximizes

$$
F = \sum_T g(score(T)), \qquad g(s) = \log(1 - e^{-s})
$$

$e^F$ is the joint probability of a legendary of _every_ selected target, and $F$ is a sum of per-target terms, which is
what a matrix can carry. That holds for a specific model. Mission yields are deterministic expected supply, craft counts
are continuous, direct legendary drops are Poisson with mean $\lambda_T$, and targets are independent of each other.
$e^F$ is this model's probability, not a measured game rate.

`objective.ts` holds $g$, $g'$ and $Q$ as `logHit`, `gPrime` and `qOf`. The search and the judge both read them, so they
agree to the bit on what a target is worth.

Since $g'(s) = 1/(e^s - 1)$, $g$ flattens as the score grows. Above a probability of about 0.999 the next craft buys
nearly nothing, and with several targets the budget goes to whichever one is still short. A nearly certain instance
therefore settles for any plan inside the solver's tolerance, not the one with the highest score.

## The tangent outer approximation

$\sum_T g(score_T)$ is not linear, so the MILP cannot carry it directly. (`solver/SPEC.md`'s introduction defines MILP,
concave, tangent, envelope and outer approximation.) Each target gets one envelope variable $z_T$, held by a row
$z_T <= \alpha_k + \beta_k * score_T$ per tangent point $k$. The solver drives each $z_T$ up to $\min_k(...)$, and the
maximization stays linear. With more than one target, a few refinement rounds add tangents at the plan found
(`solver/SPEC.md` section 5).

The envelope over-estimates $g$, except where a nearly flat tangent is written flat and can sit under $g$ by at most
1e-12 nats (`solver/SPEC.md` section 3). Over-estimating is safe only because no reported figure is read off the
approximation. The judge (`solver/evaluator.ts`) scores the chosen plan against the exact objective, and the card's
probabilities come from `craftsToProbability` on the judge's craft counts and the plan's drop rates. Preserve that
property when you change the tangent grid: an over-estimate only reorders candidates slightly, while an approximate
figure on the card would be wrong.

## Search structure

`optimizeFull` states the whole problem as one MILP and hands it to HiGHS. When HiGHS fails a solve twice, the caller
gets an error and not an empty plan (`solver/SPEC.md` section 8 has the two exceptions). The model and HiGHS's numeric
traps are in `solver/SPEC.md`. The judge's simplex has its own, in the header of `solver/simplex.ts`.

**Why a MILP.** Missions are allocated _per slot_, and crafts are continuous columns over the feasible set that the
recipe's rows carve out. Packing and the craft split are both decided inside one matrix, so there is no repair phase
(`solver/SPEC.md` section 3).

**What it costs.** A second or less on an ordinary production instance. With several targets, a sleep window, a 2x
window and the fueling pad together it can take many seconds.

**What is still wrong with it.** The arena sweep reports small invariant violations, all of the form "a more constrained
problem scored better". They are consistent with the node budget, but even extreme node budgets do not remove them all,
so the shipped budget balances run time against their number and size. A second mechanism is possible and has not been
isolated. The per-target scale $\theta_T$ is an LP maximum _subject to the budgets_, and the tangent grid is placed in
units of it, so changing a budget also re-approximates the objective. Until that is settled, the A1 and A2 monotonicity
invariants are not theorems, even at proven optimality.

**Malformed options.** A NaN launch period imposes no floor, so an option whose `actualTime` is NaN for that reason
keeps its raw duration. An option with no finite raw duration is dropped. A target with no recorded drops makes no
option at all.

## The worker boundary

The planner runs off the main thread, since a solve blocks for its whole length. The first one in a worker's life also
fetches and instantiates the WebAssembly module.

**Launch options are enumerated on the main thread.** That is the only step that needs the loot dataset, which the main
bundle already loads for the mission views. For the same reason `optimizer.worker.ts` imports `optimizeFull` directly
and not through the barrel (`index.ts`), which re-exports the dataset and would put a second copy in the worker bundle.
In the other direction, the barrel has no path to `optimizer-core`: components import the barrel, so that edge would
pull the solver and its Emscripten glue into the main chunk.

**The protocol.** Structured clone drops prototypes, so `optimizer-worker-protocol.ts` narrows `ship` to two fields on
the way out and rebuilds it on the way in. The request carries the problem and nothing else. The search budget is a node
count fixed in `DEFAULT_TUNING`, so the same request gives the same plan however loaded the machine is.

**The client.** `optimizer-client.ts` reuses one worker and numbers its requests, and only the newest one's result is
delivered. With auto-compute on, a burst of input changes queues several solves, and all but the last describe settings
the user has already changed.

- A superseded or torn-down request resolves with `null`, which callers read as "no result is coming, leave state
  alone".
- A request whose `postMessage` throws, for example a `DataCloneError`, rejects with that error and leaves the pending
  map, since no reply can settle it.
- When the worker crashes, every pending request rejects and the next one starts a new worker.

**The composable.** `useOptimizerSolve.ts` is the only caller of the client. It waits for 250 ms without a change,
creates the client on the first solve and terminates it on unmount. The app says which inputs to watch, whether they
need a solve (`onChange`), and what to post (`begin`). `begin` runs when the solve starts, so what the app captures
there describes the question the answer belongs to.

## Inventory and previous crafts

A target's `legendaryCraftProbability` depends on how many times the player has already crafted it. With a save loaded
each target uses **its own** crafted count, and a manual override applies to **every** target: `buildRecipeDag` treats
an undefined `previousCraftsOverride` as "read per target". The override feeds the probability only. Pricing always
reads the real counts. A tier with no legendary effect (a T1, or a tier an old link can still name) gets a probability
of 0.

`computeOwnedStock` counts the player's stock across all rarities, because each can be demoted to common. It means "how
many copies you can feed a recipe", never "you already own a legendary". The legendary side of the objective comes only
from crafts and mission drops.

A target that nothing in the DAG consumes is left out of the stock. `solver/model.ts` gives a conservation row only to
nodes that some recipe consumes, so its owned copies could never be spent and would only look like progress. A target
that _is_ an ingredient of another keeps its stock.

## Per-target display attribution

`craftPrimal` and `supplyByItem` are totals for the whole plan, since the judge crafts a shared component once for every
target that consumes it. `computeCraftChainTree` gives each target the part of a node's total that matches its share of
the total recursive demand, so the per-target breakdowns sum back to the plan's totals. The root follows the same rule.
A target that is itself an ingredient of another selected target gets only its own share of its pool, and the whole pool
only when nothing else demands it.

## Golden egg cost

**One linear row, in two matrices.** The cap has to be written wherever craft counts are decided. In the MILP it changes
which ingredients get gathered. The judge's craft LP carries it too, because the reported `craftPrimal` comes from
there. The judge's Frank-Wolfe works over that same polytope, so every point it visits stays inside the budget.

**The price is linear and over-states the bill.** `computeCraftUnitPrices` (`optimizer-cost.ts`) charges every craft at
the player's next price, and explains by how much that can exceed the game's falling price curve. A linear price also
fits continuous craft counts, where the game's curve is indexed by a whole craft number.

**The card reports that same price.** A player who sets a maximum craft cost and sees a plan priced on the true curve,
well below the cap, would conclude that the cap does not work. The reported figure therefore over-states what the game
will charge by the same ratio, and the card's "more than you have" note appears a little early.

The card's total prices the plan-wide `craftPrimal`. The per-node `goldenEggCost` in a craft-chain tree prices the same
quantity and takes the target's share. Under a linear price the two agree, so the split decides which target carries a
shared node's bill, not how large it is.

## Gem budget

`OptimizeArgs.gemBudget` is the **total** the plan may spend on ships: every launch together costs at most that many
gems (`solver/SPEC.md` section 19). There is no separate ceiling per ship, since a ship dearer than the whole budget
cannot be launched even once. The artifact explorer sends what the player typed. The ascension planner sends what the
visit earns over its time (`gemBudgetFor`, `humilityOptimizer.ts`). "Unlimited" sends no budget.

## Sleep

With sleep on, the player cannot launch for some hours a day. Ships still fly and land through the night, and one that
lands while the player is asleep waits. Every day is the same, and all three slots share the schedule. The plan starts
`hoursSinceWake` after the player last woke, and 0 means they just woke up. When that is past their bedtime, they are up
only to launch at the start, and then sleep the rest of the night (`solver/SPEC.md` section 17).

**The settings.** Both apps edit sleep and the 2x event through one control
(`ui/components/mission-optimizer/OptimizerScheduleSettings.vue`). `schedule-settings.ts` holds every rule about what a
stored or typed value means, and `scheduleArgsOf` turns the five fields into `OptimizeArgs`. The bounds come from
`sleep.ts` and `capacity.ts`. Sleep is off by default. Switched off, its hours are kept and the plan is made around the
clock; switched on, they are at least half an hour. A stored record without `sleepEnabled` is on when its hours are
above 0. An argument that is off is absent from the request, the problem and the solution.

**`optimizeFull` owns the translation.** Its `timeCapacityPerSlot` is the wall-clock horizon whether or not the player
sleeps. Given `sleepSeconds`, it splits that horizon into waking seconds and nights per slot, splits each option into
its daytime and overnight variants (`sleep.ts`), and hands the solver the problem of `solver/SPEC.md` sections 9 and 10.
The menu the main thread enumerates does not depend on the setting. The effort floor is applied before the split, so it
is the minimum spacing between launches by day and overnight alike.

**Only a laid-out plan reaches the card.** The solver returns a calendar with every plan, sleep window or not, and
refuses to return one that fails its own verifier (`solver/SPEC.md` sections 10 and 12). `optimizeFull` throws if the
calendar is missing. These read it:

- _Slots._ `slots`, `timeUnitsUsed` and `runningTimeSeconds` come off the calendar for every plan. With a sleep window
  the makespan is wall-clock: the first moment the player is awake after the last-finishing slot's last block ends. The
  card's idle figure is the horizon minus the busiest slot's flight time, so with sleep it also counts the rest of a
  night after a ship has landed.
- _The timeline._ Each `SlotSummary` lists its launches in order, each with its launch time and the index of its
  `choiceHistory` entry. `planTimeline` (`optimizer-views.ts`) merges runs of identical launches, never across a day on
  a sleep-aware plan. It has no day headings; the T+ times say where a day ends. Days break at the player's wake-ups,
  also when the plan starts some time after one (`sinceWake`).
- _The launch list._ Each slot launch carries the nights it is in the air for, read off its launch time and flight
  (`nightsFlown`). That can differ from the night count of the variant the solver budgeted: a re-timed launch can be
  back before bed, and a daytime one sent up in the evening lands in the night. A ship sent up at the start of a plan
  while the player should be asleep counts that night too, however soon it lands. The card's totals (`launchTotals`) and
  the timeline's overnight marks read it. They show only whether a launch is in the air at bedtime, so the same mission
  can appear both as awake and as overnight.
- _Staging._ `projectSolvedVisit` (the ascension planner's `humilityOptimizerEngine.ts`) folds a mission's daytime and
  overnight launches into one line. Its `makespanSeconds` is the wall-clock makespan, which the planner waits the visit
  out for.

## The 2x capacity event

Egg, Inc. periodically doubles every ship's capacity for 48 hours, and a mission is doubled when it _launches_ inside
the window, whenever it lands. `OptimizeArgs.eventWindowSeconds` is how much of the window is left at the plan's start,
from the player's "time left". The tool never looks it up. The window is wall-clock time, nights included.

**`optimizeFull` owns the translation.** It clamps the window to 48 hours (`MAX_DOUBLE_CAPACITY_SECONDS`,
`capacity.ts`), adds each option's doubled variants on top of the sleep variants (`capacityVariants`), and hands the
solver the problem of `solver/SPEC.md` section 11. The caller passes the menu as enumerated, so a menu and a window
cannot disagree.

**What the solution says.** Each `choiceHistory` entry carries the `variant` it flew. `event` and `overhang` are both
doubled, and one mission can appear once per variant. A launch is doubled exactly when it goes up inside the window, and
the solver's verifier holds both directions (`solver/SPEC.md` section 16). The timeline shows a divider where the window
closes. Every view folds `event` and `overhang` together and keeps a doubled launch apart from the same mission at 1x:
the totals and the legendary sources badge it, and `projectSolvedVisit` gives it a line of its own marked
`doubled: true`. The ascension planner carries that marker onto the staged launch; it does not model what a mission
brings home.

**With sleep,** a doubled launch that the day-by-day layout cannot start inside the window is flown at 1x, so the plan
and every figure on the card describe what the calendar flies (`solver/SPEC.md` section 13).

**Do not apply the doubling in `enumerateLaunchOptions`.** It divides a target's recorded drops by the mission's largest
capacity to decide whether the data is too sparse to quote. That is a statement about the dataset, and doubling it would
change which missions count as having enough data.

## The fueling pad

The game has one fueling pad for every slot. A ship fuels there for its fuel over the pad's rate, one ship at a time,
and the next starts the moment the one before it launches. So launches the plan would send together go up a fueling
apart. `OptimizeArgs.fuelingRate` is that rate in eggs a second. Both apps pass `fuelingRateOfLevel` of the player's
tank level (`fueling.ts`), not of the fuel budget. Without it every launch fuels in no time.

The solver re-times every calendar on the pad and verifies it there (`solver/SPEC.md` section 18), so every launch time
a view shows already includes the fueling. The player stays up for the launches the pad sends back to back from the
start, which can run past bedtime.

## Module boundaries

- **Nothing here imports from `tests/`, and the arena never imports `solver/verify.ts`.** The arena checks every plan
  with its own packer and its own calendar verifier (invariant C1). Sharing either would make that check circular.
- **The arena keeps its own copy of the variant rules** (`tests/arena/sleep.ts`, `tests/arena/capacity.ts`), and
  `tests/unit/sleep.spec.ts` and `tests/unit/capacity.spec.ts` hold the two to the same answers.
- **`index.ts` has no path to `optimizer-core`**, so the solver stays out of the main chunk.
  `tests/unit/spec-helpers.ts` holds the in-process `optimize()` for that reason.
- **The worker does not import the barrel**, so the loot dataset stays out of its bundle.
- **`optimizer-request.ts` and `useOptimizerSolve.ts` import the barrel**, so in the ascension planner only the lazily
  loaded panel may import them.
- **`tests/arena/solvers/highs/index.ts` registers `solver/` as the arena's entry**, so the shipped solver and the
  measured one are one code path.
