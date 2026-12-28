// The solver's types: what a problem and a plan are, and what the MILP backend takes and returns.

import type { ei } from '../../index';
import type { CraftBudget, LaunchOption, RecipeDAG } from '../types';

// One fuel budget. `egg: null` charges an option's whole `actualFuel`; an egg charges only that egg's share, from
// `fuelByEgg`.
export interface FuelAxis {
  readonly egg: ei.Egg | null;
  readonly capacity: number;
}

// What one launch of `opt` draws from `axis`.
export function fuelCostOnAxis(opt: LaunchOption, axis: FuelAxis): number {
  return axis.egg === null ? opt.actualFuel : (opt.fuelByEgg.get(axis.egg) ?? 0);
}

// The budget rule, applied only in `normalizeProblem`: a budget is absent, which means no limit, or a finite
// non-negative number. Any other value (NaN from an empty input field, a negative number, `Infinity`) becomes 0, which
// permits nothing, because reading it as unlimited would ignore a budget the caller set. A malformed `craftBudget`
// throws instead, since only a programming error produces one.
export interface PlanProblem {
  // The launches on offer, in any order. May hold duplicates and useless entries. `PlanResult.allocation` is parallel
  // to it.
  readonly options: readonly LaunchOption[];
  readonly dag: RecipeDAG;
  // Artifact node ids. The plan maximizes P(a legendary of every one of them). `normalizeProblem` drops repeats: an id
  // listed twice is one event, whose probability must not be multiplied in twice.
  readonly targets: readonly string[];
  // For the whole plan, where `timeCapacityPerSlot` is per slot.
  readonly fuelCapacity: number;
  // Per-egg budgets that replace `fuelCapacity`; an empty list is an empty tank. Absent: one tank of `fuelCapacity`
  // holding any mix of eggs.
  readonly fuelAxes?: readonly FuelAxis[];
  // Seconds; waking seconds only when `nightsPerSlot` is set.
  readonly timeCapacityPerSlot: number;
  // Whole sleep windows per slot (SPEC.md section 9). Absent: 0, so an option that spends nights is dropped.
  readonly nightsPerSlot?: number;
  // The day the nights are cut from, which has every plan laid out on real days (SPEC.md section 10). `nightsPerSlot`
  // alone is only a relaxation, so the app sets both or neither. Absent: slots are laid out back to back.
  readonly sleep?: SleepWindow;
  // Seconds left of a 2x mission capacity event, counted from t = 0 on the wall clock, nights included (SPEC.md
  // sections 11 and 13). Absent or 0: no event, and every option with a doubled `variant` is dropped.
  readonly eventWindowSeconds?: number;
  // Eggs a second the game's one fueling pad moves. Every launch of every slot is fueled there first, one ship at a
  // time, for `padSecondsOf` seconds (SPEC.md section 18). Absent: fueling takes no time.
  readonly fuelingRate?: number;
  readonly slots: number;
  // Copies of each node the player already owns, folded in before crafting.
  readonly ownedStock: ReadonlyMap<string, number>;
  // Cap on what the plan's crafts cost, in golden eggs.
  readonly craftBudget?: CraftBudget;
  // Cap on the gems all launches of the plan cost together, a doubled launch costing what its 1x twin does (SPEC.md
  // section 19). When set, an option whose `cost` is not a finite non-negative number is dropped.
  readonly gemBudget?: number;
}

export const DAY_SECONDS = 86400;

// The player's day: `DAY_SECONDS - sleepSeconds` awake, then `sleepSeconds` asleep, the same every day and for every
// slot. Sleep forbids launching and nothing else. See SPEC.md sections 10 and 17.
export interface SleepWindow {
  readonly sleepSeconds: number;
  // The plan's length on the wall clock, nights included.
  readonly horizonSeconds: number;
  // Seconds since the player last woke up, at t = 0. Past the waking window the player is up in the night only to
  // launch, and then asleep until the wake-up at `DAY_SECONDS - wakeOffsetSeconds`. Absent or 0: the plan starts at a
  // wake-up.
  readonly wakeOffsetSeconds?: number;
}

// A problem that has been through `normalizeProblem`: its fuel axes are filled in and its budgets obey the rule above.
export interface NormalizedProblem extends PlanProblem {
  readonly fuelAxes: readonly FuelAxis[];
}

const EMPTY_TANK: FuelAxis = { egg: null, capacity: 0 };

function capacityOf(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// Nights are whole: a ship cannot spend part of one.
function wholeCapacityOf(value: number): number {
  return Math.floor(capacityOf(value));
}

// Idempotent, so `optimizeFull` and `buildModel` both call it without knowing whether the other has. An optional field
// that is absent stays absent.
export function normalizeProblem(problem: PlanProblem): NormalizedProblem {
  const budget = problem.craftBudget;
  if (budget && (!Number.isFinite(budget.capacity) || budget.capacity < 0)) {
    throw new Error(`craft budget capacity must be finite and non-negative, got ${budget.capacity}`);
  }
  const axes = problem.fuelAxes ?? [{ egg: null, capacity: problem.fuelCapacity }];
  return {
    ...problem,
    targets: [...new Set(problem.targets)],
    fuelCapacity: capacityOf(problem.fuelCapacity),
    // An empty list has to become an axis of 0: no axis at all would leave fuel unlimited.
    fuelAxes: axes.length > 0 ? axes.map(ax => ({ egg: ax.egg, capacity: capacityOf(ax.capacity) })) : [EMPTY_TANK],
    timeCapacityPerSlot: capacityOf(problem.timeCapacityPerSlot),
    ...(problem.gemBudget === undefined ? {} : { gemBudget: capacityOf(problem.gemBudget) }),
    ...(problem.nightsPerSlot === undefined ? {} : { nightsPerSlot: wholeCapacityOf(problem.nightsPerSlot) }),
    ...(problem.sleep === undefined ? {} : { sleep: sleepWindowOf(problem.sleep) }),
    ...(problem.eventWindowSeconds === undefined ? {} : { eventWindowSeconds: capacityOf(problem.eventWindowSeconds) }),
    ...(problem.fuelingRate === undefined ? {} : { fuelingRate: fuelingRateOf(problem.fuelingRate) }),
  };
}

// The rate is not a budget, and a malformed one throws because no reading of it is safe: 0 would mean no ship is ever
// fueled, and a non-finite rate would fuel every ship in no time.
function fuelingRateOf(rate: number): number {
  if (!Number.isFinite(rate) || !(rate > 0)) throw new Error(`fueling rate must be a positive number, got ${rate}`);
  return rate;
}

// Seconds the pad takes to fuel one launch of `opt` at `rate` eggs a second. Egg types do not fuel side by side. 0
// without a rate.
export function padSecondsOf(opt: Pick<LaunchOption, 'actualFuel'>, rate: number | undefined): number {
  return rate !== undefined && rate > 0 ? opt.actualFuel / rate : 0;
}

// The horizon is a budget. The other two fields throw when malformed, because no reading is safe: 0 seconds of sleep
// would let launches go up in the night, and a whole day of it would forbid every launch. A wake offset of 0 is left
// out, so it normalizes to the same problem as an absent one.
function sleepWindowOf(sleep: SleepWindow): SleepWindow {
  if (!Number.isFinite(sleep.sleepSeconds) || sleep.sleepSeconds < 0 || sleep.sleepSeconds >= DAY_SECONDS) {
    throw new Error(`sleep window must be in [0, ${DAY_SECONDS}) seconds, got ${sleep.sleepSeconds}`);
  }
  const offset = sleep.wakeOffsetSeconds;
  if (offset !== undefined && (!Number.isFinite(offset) || offset < 0 || offset >= DAY_SECONDS)) {
    throw new Error(`wake offset must be in [0, ${DAY_SECONDS}) seconds, got ${offset}`);
  }
  const wake = offset ?? 0;
  return {
    sleepSeconds: sleep.sleepSeconds,
    horizonSeconds: capacityOf(sleep.horizonSeconds),
    ...(wake > 0 && { wakeOffsetSeconds: wake }),
  };
}

// What a planner says its own plan is worth. Supplying it opts into the arena's C2-honesty and C3-joint-product checks.
export interface PlanReport {
  jointProbability: number;
  perTarget: number[]; // parallel to problem.targets
}

// The craft counts behind a `PlanReport`, from the judge's craft LP and keyed by recipe node id: `byNode` over the
// whole plan, `byTarget` each target's own count at the same LP point.
export interface CraftSplitReport {
  byNode: Map<string, number>;
  byTarget: Map<string, number>;
}

// One launch on a slot's timeline. From `launchAt` it holds its slot for `wakingSeconds + nights * sleepSeconds`, or
// for its option's `atStartSeconds` when that is set.
export interface CalendarLaunch {
  // Index into `problem.options`, and that option's id, so a reader can check one against the other.
  option: number;
  optionId: string;
  // Seconds from the plan's start.
  launchAt: number;
  wakingSeconds: number;
  nights: number;
  // Whether it flies at 2x capacity: its option is an `event` or `overhang` variant (SPEC.md section 11).
  doubled: boolean;
}

// What laying the plan out took. Diagnostics only: nothing reads them to decide anything.
export interface LayoutStats {
  // Launches the solve planned and the layout could not place, overnight ones included.
  launchesTrimmed: number;
  // Of those, overnight launches dropped because no order tried for the slot's overnight ships fits its days.
  overnightTrimmed: number;
  // Layout MILPs solved, margin re-solves included. A slot the greedy pass places whole needs none.
  layoutSolves: number;
  // Re-solves with a one-second margin, after a rounded layout failed its exact re-check (SPEC.md section 10).
  marginResolves: number;
  // Slot layouts the verifier rejected. Each costs the slot a launch, and the slot is laid out again.
  verifierRetries: number;
  // Doubled launches flown at 1x because they could not start inside the 2x window (SPEC.md section 13). They still
  // fly, so they are not in `launchesTrimmed`. This and `launchesPromoted` are present only when the problem has an
  // event window.
  launchesDemoted?: number;
  // 1x launches that went up inside the 2x window and so are flown doubled (SPEC.md section 16).
  launchesPromoted?: number;
  // Natural log of the plan's joint before layout, by the solver's judge at `STEERING_PRECISION`. The delivered plan's
  // joint can be lower (SPEC.md section 14). Absent when the solve found no plan to lay out.
  plannedLogJoint?: number;
}

export interface PlanResult {
  // Launches per option, parallel to `problem.options`: non-negative integers, within every budget, that pack into the
  // slots.
  allocation: number[];
  // This and `craftSplit` are absent when no report was asked for, or when the judge could not re-derive the plan.
  reported?: PlanReport;
  craftSplit?: CraftSplitReport;
  // Per slot, its launches in launch order. They passed the verifier and account for every launch in `allocation`
  // (SPEC.md sections 10 and 12). `solveWith` always returns one. Optional because an arena candidate may return an
  // allocation alone when the problem has no sleep window, no event window and no fueling rate.
  calendar?: CalendarLaunch[][];
  // Present exactly when the problem has `sleep` or a `fuelingRate`.
  layoutStats?: LayoutStats;
}

// HiGHS treats any bound at or beyond this magnitude as infinite.
export const INF = 1e30;

export interface MilpModel {
  columnCount: number;
  columnLower: Float64Array;
  columnUpper: Float64Array;
  columnIsInteger: Uint8Array;
  // Always maximized.
  objective: Float64Array;
  rowCount: number;
  // One per row, parallel to `offsets`. `highs.ts` writes them into the LP text, so a row that HiGHS or `Rows.end`
  // complains about can be found by name (SPEC.md section 3).
  rowNames: string[];
  rowLower: Float64Array;
  rowUpper: Float64Array;
  // Row-major sparse matrix. `offsets` holds one start per row (length `rowCount`, not `rowCount + 1`); the last row
  // runs to the end of `indices`.
  offsets: Int32Array;
  indices: Int32Array;
  values: Float64Array;
}

export type MilpStatus =
  | 'optimal'
  // a feasible incumbent, but the search stopped on a limit
  | 'feasible'
  | 'infeasible'
  // no finite optimum, so any point HiGHS reports is a waypoint on a ray and not a plan
  | 'unbounded'
  // no usable primal solution came back
  | 'unknown';

export interface MilpSolution {
  status: MilpStatus;
  // Why the backend threw; only ever with `status: 'unknown'`. Absent when the solve stopped on a limit with no
  // incumbent.
  failure?: string;
  // Only meaningful when `status` is 'optimal' or 'feasible', as is `columnValues`.
  objective: number;
  columnValues: Float64Array;
}

// Counts and gaps, never a time limit; see SPEC.md section 7.
export interface MilpLimits {
  // 0 means no branching beyond the root. Must be a whole number inside int32: the wasm binding throws on any other
  // value, which `highs.ts` reads as a failed solve.
  maxNodes: number;
  relGap: number;
  // Adds `SOLVER_RETRY_OPTIONS`, for the second attempt after HiGHS fails outright (SPEC.md section 8). Absent: false.
  retry?: boolean;
}

export type MilpSolve = (model: MilpModel, limits: MilpLimits) => MilpSolution;

// Pinned on every solve, so that a plan depends on the model and the limits alone (SPEC.md section 7).
export const SOLVER_OPTIONS: Readonly<Record<string, boolean | number | string>> = {
  output_flag: false,
  log_to_console: false,
  threads: 1,
  parallel: 'off',
  random_seed: 0,
  // Faster off, at the same joint probability; see SPEC.md section 8.
  presolve: 'off',
  primal_feasibility_tolerance: 1e-9,
  // The default is 1e-6. HiGHS may overfill a slot row by up to this tolerance, and the arena's packer admits at most
  // `capacity + 1e-9`, so a looser value lets the solver return a plan the arena rejects.
  mip_feasibility_tolerance: 1e-9,
  // One order below the default. At HiGHS's documented minimum of 1e-10 the simplex fails outright ("HiGHS error -1").
  // See SPEC.md section 4.
  dual_feasibility_tolerance: 1e-8,
};

// What the second attempt changes. HiGHS can fail with "HiGHS error -1" on a model it reads without trouble, with
// presolve on and, on other models, with it off. Turning it on takes a different code path through the same model and
// is as deterministic as the first attempt. See SPEC.md section 8.
export const SOLVER_RETRY_OPTIONS: Readonly<Record<string, boolean | number | string>> = { presolve: 'on' };
