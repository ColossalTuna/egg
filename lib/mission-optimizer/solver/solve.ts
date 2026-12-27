// The solve (SPEC.md section 5). Each target's concave g is replaced by its tangents on a grid, which makes the problem
// a MILP that HiGHS can take, and a few rounds add tangents at the incumbent. The judge (`evaluator.ts`) picks between
// the plans found, and the best one is laid out and verified.

import type {
  CalendarLaunch,
  CraftSplitReport,
  LayoutStats,
  MilpLimits,
  MilpModel,
  MilpSolution,
  MilpSolve,
  PlanProblem,
  PlanResult,
} from './types';
import { padSecondsOf } from './types';
import {
  EXACT_PRECISION,
  STEERING_PRECISION,
  BUDGET_TOL,
  evaluateCounts,
  exceedsLaunchBudgets,
  type EvalResult,
} from './evaluator';
import { buildModel, type Model } from './model';
import {
  RowRangeError,
  buildOaMilp,
  decodeCounts,
  effectiveQs,
  extendedGrid,
  layoutOf,
  nCol,
  scaleLps,
  type Layout,
} from './milp';
import { logHit } from '../objective';
import type { LaunchOption } from '../types';
import { layOutPlan, timelineOf } from './layout';
import { doubledCopiesOnMenu, padFault, slotFault, startChain } from './verify';

export interface Tuning {
  maxNodes: number;
  // Tangent points per target, in units of theta, each in (0, 1].
  sigmaGrid: readonly number[];
}

// SPEC.md sections 5 and 7 give the reasons for these, the grid and the MILP limits.
const SIGMA_FLOOR = 1e-2;
const SIGMA_CUTS = 50;

export function logGrid(floor: number, count: number): number[] {
  // One point would divide by zero, and `buildOaMilp` skips NaN tangents, so every plan would score the same.
  if (!Number.isInteger(count) || count < 2) throw new Error(`tangent grid needs at least 2 points, got ${count}`);
  if (!(floor > 0) || floor >= 1) throw new Error(`tangent grid floor must lie in (0, 1), got ${floor}`);
  const decades = Math.log10(floor);
  return Array.from({ length: count }, (_, i) => 10 ** ((decades * i) / (count - 1)));
}

// Worst-case gap between g and its tangent envelope on a `logGrid`, in nats.
export function envelopeErrorNats(floor: number, count: number): number {
  const decadesPerCut = Math.abs(Math.log10(floor)) / (count - 1);
  return (decadesPerCut * Math.LN10) ** 2 / 8;
}

export const DEFAULT_TUNING: Tuning = { maxNodes: 1200, sigmaGrid: logGrid(SIGMA_FLOOR, SIGMA_CUTS) };

const MIP_REL_GAP = 1e-6;

// Envelope refinement (SPEC.md section 5). After each solve, a target whose envelope sits more than `REFINE_TOL` nats
// above g at the incumbent's own score gets a tangent there, and the MILP is solved again, up to `REFINE_ROUNDS` times.
const REFINE_ROUNDS = 4;
const REFINE_TOL = 1e-9;
// How far the envelope may overstate the incumbent without another round, in nats summed over the targets, when the
// plan is laid out around sleep or the pad. This is half a percent of the joint, and the layout costs such a plan more.
// Without either the MILP's plan is flown as it is, so it is refined all the way.
const REFINE_SLACK_LAID_OUT = 5e-3;
// The lowest point a round adds for a target the incumbent leaves unscored.
const REFINE_SIGMA_FLOOR = 1e-12;
// Relative distance within which two tangent points count as one. The envelopes they give differ by far less than
// `REFINE_TOL`.
const REFINE_POINT_RTOL = 1e-5;

// Slack on a slot row, in seconds: the arena packer's own tolerance, which it must not exceed (SPEC.md section 6).
const SLOT_TOL = 1e-9;

// Per class, per slot, the launch counts in the incumbent's class columns, rounded. Null when they do not pack
// `counts`: a count is over the class's cap, or a class's slots do not add up to its groups' totals. The totals and the
// slot columns round independently, so a fractional point can decode into the second case (SOL-10).
function slotCountsOf(
  model: Model,
  layout: Layout,
  columnValues: Float64Array,
  counts: readonly number[]
): number[][] | null {
  const classTotals = new Array<number>(layout.classes).fill(0);
  for (let g = 0; g < layout.groups; g++) classTotals[layout.classOf[g]] += counts[g];
  const perClass: number[][] = [];
  for (let c = 0; c < layout.classes; c++) {
    const row: number[] = [];
    let total = 0;
    for (let k = 0; k < model.slots; k++) {
      const raw = columnValues[nCol(layout, c, k)];
      const v = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
      if (v > layout.classCap[c]) return null;
      row.push(v);
      total += v;
    }
    if (total !== classTotals[c]) return null;
    perClass.push(row);
  }
  return perClass;
}

// With either, the MILP is a relaxation, and the layout trims what does not fit (SPEC.md sections 10 and 18).
function hasSleepOrPad(model: Model): boolean {
  return model.day !== null || model.fuelingRate > 0;
}

// Whether the rounded plan still fits the MILP's budgets (SPEC.md section 6). Two kinds of row are not re-checked. No
// allocation can breach the craft budget, which binds on the craft split the judge solves for under the same row. The
// per-day fit rows and the pad's rows are the layout's to make good.
function fitsBudgets(model: Model, layout: Layout, columnValues: Float64Array, counts: readonly number[]): boolean {
  if (exceedsLaunchBudgets(model, counts)) return false;
  const perClass = slotCountsOf(model, layout, columnValues, counts);
  if (!perClass) return false;
  // Whether in every slot the launches, each drawing `perLaunch(c)` by its class, draw at most `limit`.
  const everySlotWithin = (limit: number, perLaunch: (c: number) => number): boolean => {
    const loads = new Array<number>(model.slots).fill(0);
    perClass.forEach((row, c) => row.forEach((n, k) => (loads[k] += n * perLaunch(c))));
    return !loads.some(load => load > limit);
  };
  const { classVariant } = layout;
  // Seconds get the slot row's tolerance. Nights and launches are whole numbers, compared exactly.
  return (
    everySlotWithin(model.timeCapacitySeconds + SLOT_TOL, c => layout.classCharge[c]) &&
    everySlotWithin(model.nightsPerSlot, c => layout.classNights[c]) &&
    everySlotWithin(model.eventWindowBudget + SLOT_TOL, c =>
      classVariant[c] === 'event' ? layout.classSeconds[c] : 0
    ) &&
    everySlotWithin(model.eventWindowNights, c => (classVariant[c] === 'event' ? layout.classNights[c] : 0)) &&
    everySlotWithin(1, c => (classVariant[c] === 'overhang' ? 1 : 0)) &&
    everySlotWithin(1, c => (layout.classAtStart[c] ? 1 : 0)) &&
    (model.eventWindowSeconds > 0 || everySlotWithin(0, c => (classVariant[c] === 'normal' ? 0 : 1)))
  );
}

export interface SolveOptions {
  report?: boolean;
}

// What every result carries besides its allocation. `emit` reports `layoutStats` only with a sleep window or the pad.
interface Laid {
  calendar: CalendarLaunch[][];
  layoutStats: LayoutStats;
}

const noLaunches = (model: Model) => new Array<number>(model.groups.length).fill(0);

function emptyLaid(model: Model): Laid {
  return {
    calendar: Array.from({ length: model.slots }, () => []),
    layoutStats: {
      launchesTrimmed: 0,
      overnightTrimmed: 0,
      layoutSolves: 0,
      marginResolves: 0,
      verifierRetries: 0,
      ...(model.eventWindowSeconds > 0 && { launchesDemoted: 0, launchesPromoted: 0 }),
    },
  };
}

// The first way a launch disagrees with the option it names, or null.
function launchFault(launch: CalendarLaunch, option: LaunchOption | undefined): string | null {
  if (option === undefined || option.id !== launch.optionId) {
    return `names option ${launch.option} as ${launch.optionId}`;
  }
  if (option.actualTime !== launch.wakingSeconds || (option.nights ?? 0) !== launch.nights) {
    return `times option ${launch.option} as ${launch.wakingSeconds}s and ${launch.nights} night(s)`;
  }
  const variant = option.variant ?? 'normal';
  if (launch.doubled !== (variant !== 'normal')) {
    return `flies option ${launch.option} (${variant}) as doubled=${launch.doubled}`;
  }
  return null;
}

// The first thing wrong with a plan about to be returned, or null.
function planFault(
  problem: PlanProblem,
  model: Model,
  allocation: readonly number[],
  calendar: CalendarLaunch[][]
): string | null {
  const { options } = problem;
  if (calendar.length !== model.slots) {
    return `${calendar.length} slot(s) in the calendar, ${model.slots} in the problem`;
  }

  // The pad's rule spans the slots, and the start chain that `slotFault` needs is read off the same times (SPEC.md
  // section 18).
  let chain: boolean[][] | null = null;
  if (model.fuelingRate > 0) {
    const pads = calendar.map(launches =>
      launches.map(l => ({
        launchAt: l.launchAt,
        padSeconds: padSecondsOf(options[l.option] ?? { actualFuel: NaN }, model.fuelingRate),
      }))
    );
    const fault = padFault(pads);
    if (fault !== null) return fault;
    chain = startChain(pads);
  }

  const copies = doubledCopiesOnMenu(options);
  const sleep = timelineOf(model);
  const flown = new Array<number>(allocation.length).fill(0);
  for (let k = 0; k < calendar.length; k++) {
    for (const launch of calendar[k]) {
      const fault = launchFault(launch, options[launch.option]);
      if (fault !== null) return `slot ${k} ${fault}`;
      flown[launch.option]++;
    }
    const timed = calendar[k].map((launch, i) => ({
      ...launch,
      eventCopy: copies[launch.option].event,
      overhangCopy: copies[launch.option].overhang,
      startChain: chain?.[k][i],
      atStartSeconds: options[launch.option].atStartSeconds,
    }));
    const fault = slotFault(timed, sleep, model.eventWindowSeconds);
    if (fault !== null) return `slot ${k}: ${fault}`;
  }
  for (let i = 0; i < allocation.length; i++) {
    if (flown[i] !== allocation[i]) return `option ${i} is allocated ${allocation[i]} but flown ${flown[i]} time(s)`;
  }

  // The total gem cap, from the options' own prices and not the groups' fractions of it.
  if (Number.isFinite(model.gemBudget)) {
    const gems = allocation.reduce((total, n, i) => (n > 0 ? total + n * options[i].cost : total), 0);
    if (!(gems <= model.gemBudget * (1 + BUDGET_TOL))) return `its ships cost ${gems} gems of ${model.gemBudget}`;
  }
  return null;
}

// Throws rather than return a plan that fails verification. It reads the menu and the calendar, never the layout's own
// figures, so an error in the layout cannot hide itself.
export function assertVerified(
  problem: PlanProblem,
  model: Model,
  allocation: readonly number[],
  calendar: CalendarLaunch[][]
): void {
  const fault = planFault(problem, model, allocation, calendar);
  if (fault !== null) {
    throw new Error(`solver: refusing to return a plan whose calendar fails verification: ${fault}`);
  }
}

// The judge's evaluation for the report. It can throw (see `solveCraft` in `evaluator.ts`), so a failure at the exact
// precision falls back to the one the plan was selected under (SOL-20(b)). Null when both throw.
function evaluateForReport(model: Model, counts: readonly number[]): EvalResult | null {
  for (const precision of [EXACT_PRECISION, STEERING_PRECISION]) {
    try {
      return evaluateCounts(model, counts, precision);
    } catch {
      // Try the next precision.
    }
  }
  return null;
}

function emit(problem: PlanProblem, model: Model, counts: readonly number[], report: boolean, laid: Laid): PlanResult {
  const allocation = new Array<number>(problem.options.length).fill(0);
  for (let g = 0; g < model.groups.length; g++) {
    if (counts[g] > 0) allocation[model.groups[g].members[0]] += counts[g];
  }
  assertVerified(problem, model, allocation, laid.calendar);
  const extra = {
    calendar: laid.calendar,
    ...(hasSleepOrPad(model) && { layoutStats: laid.layoutStats }),
  };
  if (!report) return { allocation, ...extra };

  const finalEval = evaluateForReport(model, counts);
  if (finalEval === null) return { allocation, ...extra };
  const scored = finalEval.scores.map(s => (s > 0 ? -Math.expm1(-s) : 0));
  const craftSplit = splitOf(model, finalEval.crafts);
  const perTarget = new Array<number>(scored.length);
  for (let t = 0; t < scored.length; t++) perTarget[model.requestedOrder[t]] = scored[t];
  // Multiplied in the model's target order. Float multiplication is not associative, so the caller's order would change
  // the reported joint.
  let jointProbability = 1;
  for (const p of scored) jointProbability *= p;
  return { allocation, reported: { jointProbability, perTarget }, craftSplit, ...extra };
}

// A craft count at or below this is the LP's zero.
const CRAFT_EPS = 1e-9;

function splitOf(model: Model, crafts: EvalResult['crafts']): CraftSplitReport {
  const byNode = new Map<string, number>();
  for (let p = 0; p < model.craftables.length; p++) {
    if (crafts.byCraftable[p] > CRAFT_EPS) byNode.set(model.craftables[p], crafts.byCraftable[p]);
  }
  // Every craftable target gets an entry, zero included. An absent one has no craft column.
  const byTarget = new Map<string, number>();
  for (let t = 0; t < model.sortedTargets.length; t++) {
    if (model.targetCraftIdx[t] >= 0) byTarget.set(model.sortedTargets[t], crafts.byTarget[t]);
  }
  return { byNode, byTarget };
}

// Only these two statuses carry a point that is a plan. `feasible` is the incumbent HiGHS held when it hit a limit.
const solved = (solution: MilpSolution) => solution.status === 'optimal' || solution.status === 'feasible';

// Theta per target: its highest score within the budgets when it is the only target, the unit of its tangent grid
// (SPEC.md section 4). Null when some target has none. Either no allocation scores it, so every plan's joint is 0, or
// its LP found no finite optimum.
function scales(model: Model, qs: readonly number[], solve: MilpSolve, limits: MilpLimits): number[] | null {
  const layout = layoutOf(model, 'scale');
  const scaleLp = scaleLps(model, qs);
  const theta: number[] = [];
  for (let t = 0; t < model.sortedTargets.length; t++) {
    const solution = solveOrRetry(solve, scaleLp(t), limits);
    if (!solved(solution)) return null;
    const value = solution.columnValues[layout.scoreBase + t];
    if (!(value > 0) || !Number.isFinite(value)) return null;
    theta.push(value);
  }
  return theta;
}

// HiGHS threw twice on one model, which is a failed solve and says nothing about the model. It propagates when there is
// no plan to return without that solve, so that the caller reports an error and not an empty plan (STA-13).
export class SolverFailure extends Error {
  constructor(reason: string) {
    super(`HiGHS failed: ${reason}`);
    this.name = 'SolverFailure';
  }
}

// One solve, and one more with `SOLVER_RETRY_OPTIONS` when HiGHS returns neither a point nor a verdict on the model
// (SPEC.md section 8). Infeasible and unbounded are verdicts, so they are not retried.
function solveOrRetry(solve: MilpSolve, model: MilpModel, limits: MilpLimits): MilpSolution {
  const first = solve(model, limits);
  if (first.status !== 'unknown') return first;
  const second = solve(model, { ...limits, retry: true });
  if (second.status === 'unknown' && second.failure !== undefined) throw new SolverFailure(second.failure);
  return second;
}

interface Incumbent {
  counts: number[];
  // The MILP's columns, or a fallback plan's in the same layout. `layOutPlan` reads the slot counts off them.
  columnValues: Float64Array;
  value: number;
}

// A plan's value for choosing between plans. One the judge throws on ranks below everything, the empty plan included.
function judged(model: Model, counts: readonly number[]): number {
  try {
    return evaluateCounts(model, counts, STEERING_PRECISION).logJoint;
  } catch {
    return -Infinity;
  }
}

function offer(model: Model, best: Incumbent, counts: number[], columnValues: Float64Array): void {
  const value = judged(model, counts);
  if (value > best.value) {
    best.counts = counts;
    best.columnValues = columnValues;
    best.value = value;
  }
}

const launchesNothing = (counts: readonly number[]) => counts.every(n => n === 0);

// The point at which to cut a target's envelope next, or null when another cut would gain nothing. `cut` holds the
// points already cut. `sigma` is the incumbent's score, and `gap` the nats by which the envelope overstates g there.
function nextTangent(cut: readonly number[], sigma: number, gap: number): number | null {
  if (!(sigma > 0) || !Number.isFinite(sigma)) {
    // The incumbent leaves the target unscored, and g has no tangent at zero. A lower tangent makes that cost more.
    const lower = Math.min(...cut) / 100;
    return lower >= REFINE_SIGMA_FLOOR ? lower : null;
  }
  const alreadyCut = cut.some(p => Math.abs(p - sigma) <= REFINE_POINT_RTOL * Math.max(p, sigma));
  return sigma <= 1 && gap > REFINE_TOL && !alreadyCut ? sigma : null;
}

// Theta per target, then up to `REFINE_ROUNDS + 1` MILP solves, offering every incumbent that fits to `best`. Leaves
// `best` alone when some target has no usable theta or HiGHS returns no point.
function outerApproximation(model: Model, solve: MilpSolve, tuning: Tuning, best: Incumbent): void {
  const qs = effectiveQs(model);
  const limits: MilpLimits = { maxNodes: tuning.maxNodes, relGap: MIP_REL_GAP };
  const theta = scales(model, qs, solve, limits);
  if (!theta) return;

  const layout = layoutOf(model, 'oa');
  const extra: number[][] = theta.map(() => []);
  const grids = theta.map(th => extendedGrid(tuning.sigmaGrid, th));
  // With one target the envelope is increasing in sigma under any grid, so another round cannot move the argmax.
  const rounds = layout.targets > 1 ? REFINE_ROUNDS : 0;
  const slack = hasSleepOrPad(model) ? REFINE_SLACK_LAID_OUT : 0;
  for (let round = 0; round <= rounds; round++) {
    let solution: MilpSolution;
    try {
      solution = solveOrRetry(solve, buildOaMilp(model, qs, theta, tuning.sigmaGrid, extra), limits);
    } catch (error: unknown) {
      // A round that fails does not cost the plan an earlier one found.
      if (error instanceof SolverFailure && !launchesNothing(best.counts)) return;
      throw error;
    }
    if (!solved(solution)) return;

    const counts = decodeCounts(model, layout, solution.columnValues);
    if (fitsBudgets(model, layout, solution.columnValues, counts)) offer(model, best, counts, solution.columnValues);

    let added = false;
    // The most any other plan could beat this incumbent by, up to the MILP's own gap: Infinity when it leaves a target
    // unscored.
    let overstated = 0;
    for (let t = 0; t < layout.targets; t++) {
      const sigma = solution.columnValues[layout.scoreBase + t];
      const gap = solution.columnValues[layout.envelopeBase + t] - logHit(theta[t] * sigma);
      overstated += gap;
      const next = nextTangent([...grids[t], ...extra[t]], sigma, gap);
      if (next !== null) {
        extra[t].push(next);
        added = true;
      }
    }
    if (!added || overstated <= slack) return;
  }
}

// The plans that need no MILP: each group alone, flown as often as its own budgets and the slots allow, dealt evenly
// across the slots (SPEC.md section 5). `offer` keeps one only if it beats `best`, which can be an empty plan that
// scores on owned inventory.
function singleGroupPlans(model: Model, best: Incumbent): void {
  const layout = layoutOf(model, 'oa');
  for (let g = 0; g < model.groups.length; g++) {
    const c = layout.classOf[g];
    const n = Math.floor(Math.min(model.groups[g].cap, model.slots * layout.classCap[c]));
    if (!(n >= 1)) continue;
    const counts = noLaunches(model);
    counts[g] = n;
    const columnValues = new Float64Array(layout.columnCount);
    columnValues[layout.groupTotalBase + g] = n;
    for (let k = 0; k < model.slots; k++) {
      columnValues[nCol(layout, c, k)] = Math.floor(n / model.slots) + (k < n % model.slots ? 1 : 0);
    }
    if (!fitsBudgets(model, layout, columnValues, counts)) continue;
    offer(model, best, counts, columnValues);
  }
}

// The fallback for a problem with a 2x window whose own solve gave no plan (SPEC.md section 16): solve it without the
// window, then fly that calendar under the window with every launch that goes up inside it doubled. Null when that is
// no better than the empty plan, or when the calendar has a `normal` T+0 launch, which the model drops under a window.
function withoutWindow(
  problem: PlanProblem,
  model: Model,
  solve: MilpSolve,
  tuning: Tuning
): { counts: number[]; laid: Laid } | null {
  const plain = solveWith({ ...problem, eventWindowSeconds: undefined }, solve, tuning);
  const groupOf = new Map<number, number>();
  model.groups.forEach((grp, g) => grp.members.forEach(option => groupOf.set(option, g)));
  const counts = noLaunches(model);
  for (let option = 0; option < plain.allocation.length; option++) {
    if (!(plain.allocation[option] > 0)) continue;
    const g = groupOf.get(option);
    if (g === undefined) return null;
    counts[g] += plain.allocation[option];
  }
  if (!plain.calendar || launchesNothing(counts)) return null;
  const laid = layOutPlan(
    model,
    layoutOf(model, 'oa'),
    new Float64Array(0),
    counts,
    problem.options,
    solve,
    c => judged(model, c),
    slotFault,
    plain.calendar
  );
  if (!(judged(model, laid.counts) > judged(model, noLaunches(model)))) return null;
  // Promotion happened in this layout, and the rest of the work in the windowless solve's.
  const layoutStats: LayoutStats = plain.layoutStats
    ? {
        ...plain.layoutStats,
        launchesTrimmed: plain.layoutStats.launchesTrimmed + laid.stats.launchesTrimmed,
        launchesDemoted: 0,
        launchesPromoted: laid.stats.launchesPromoted ?? 0,
      }
    : laid.stats;
  return { counts: laid.counts, laid: { calendar: laid.calendar, layoutStats } };
}

export function solveWith(
  problem: PlanProblem,
  solve: MilpSolve,
  tuning: Tuning = DEFAULT_TUNING,
  { report = false }: SolveOptions = {}
): PlanResult {
  const model = buildModel(problem);
  const empty = noLaunches(model);
  const emitEmpty = (laid = emptyLaid(model)) => emit(problem, model, empty, report, laid);
  if (model.groups.length === 0 || model.sortedTargets.length === 0) return emitEmpty();
  const hasWindow = model.eventWindowSeconds > 0;
  // The answer when this problem's own solve gives no plan.
  const fallBack = (): PlanResult => {
    const plan = hasWindow ? withoutWindow(problem, model, solve, tuning) : null;
    return plan ? emit(problem, model, plan.counts, report, plan.laid) : emitEmpty();
  };

  const best: Incumbent = { counts: empty, columnValues: new Float64Array(0), value: judged(model, empty) };
  try {
    outerApproximation(model, solve, tuning, best);
  } catch (error: unknown) {
    // A row no scale can write (SOL-11/12) comes from the inputs' magnitudes, and a HiGHS failure still leaves the
    // problem without the window to try. The fallbacks below answer both.
    const recoverable = error instanceof RowRangeError || (error instanceof SolverFailure && hasWindow);
    if (!recoverable) throw error;
  }
  if (launchesNothing(best.counts) && !hasWindow) singleGroupPlans(model, best);
  if (launchesNothing(best.counts)) return fallBack();

  // The layout can trim, demote or promote launches. So the plan it returns is judged again, and everything reported
  // describes that plan.
  const judge = (c: readonly number[]) => judged(model, c);
  const laid = layOutPlan(model, layoutOf(model, 'oa'), best.columnValues, best.counts, problem.options, solve, judge);
  const { counts, calendar, stats: layoutStats } = laid;
  layoutStats.plannedLogJoint = best.value;
  const unchanged = layoutStats.launchesTrimmed === 0 && !layoutStats.launchesDemoted && !layoutStats.launchesPromoted;
  if (unchanged || judged(model, counts) > judged(model, empty)) {
    return emit(problem, model, counts, report, { calendar, layoutStats });
  }
  return hasWindow ? fallBack() : emitEmpty({ ...emptyLaid(model), layoutStats });
}
