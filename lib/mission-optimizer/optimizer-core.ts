// The mission-plan pipeline: states a request as the solver's problem, solves it, and reports the plan as an
// `OptimizerSolution`. See OPTIMIZER.md for the objective.

import type {
  CraftBudget,
  LaunchOption,
  LaunchSolution,
  OptimizerSolution,
  RecipeDAG,
  SlotSummary,
  TargetProbability,
} from './types';
import { ei } from '../index';
import { craftsToProbability } from './objective';
import { capacityVariants, eventWindowSecondsOf } from './capacity';
import { sleepCapacity, sleepSecondsOf, sleepVariants, startVariants, wakeOffsetSecondsOf } from './sleep';
import { loadHighs } from './solver/highs';
import { DEFAULT_TUNING, solveWith } from './solver/solve';
import {
  DAY_SECONDS,
  fuelCostOnAxis,
  normalizeProblem,
  type CalendarLaunch,
  type CraftSplitReport,
  type NormalizedProblem,
} from './solver/types';
import { VERIFY_TOL_SECONDS } from './solver/verify';

// A charge of this many seconds or fewer counts as none.
const ZERO_TOL = 1e-9;

// The game's mission slots.
export const NUM_SLOTS = 3;

// Every budget here is absent for no limit, or a finite non-negative number. `normalizeProblem` says how a malformed
// one is read.
export interface OptimizeArgs {
  // The menu as `enumerateLaunchOptions` makes it. `optimizeFull` adds the sleep and event variants.
  options: LaunchOption[];
  recipeDag: RecipeDAG;
  desiredArtifactNodeIds: string[];
  fuelCapacity: number;
  // The fuel stocked in the player's tank, egg by egg. Present, it replaces `fuelCapacity`.
  fuelByEggCapacity?: Map<ei.Egg, number>;
  // Wall-clock seconds each slot may run, nights included.
  timeCapacityPerSlot: number;
  // Seconds a day the player sleeps and cannot launch. Absent or 0: the plan runs around the clock.
  sleepSeconds?: number;
  // Seconds since the player last woke, at the plan's start (`solver/SPEC.md` section 17). Absent, 0, or a day or more:
  // the plan starts at wake-up. Ignored without `sleepSeconds`.
  wakeOffsetSeconds?: number;
  // Seconds left of a 2x mission capacity event, starting now and capped at `MAX_DOUBLE_CAPACITY_SECONDS`. No event if
  // absent or 0.
  eventWindowSeconds?: number;
  // Eggs a second the game's one fueling pad moves into a ship, from `fuelingRateOfLevel` (`solver/SPEC.md` section
  // 18). Absent: fueling takes no time.
  fuelingRate?: number;
  ownedStock: Map<string, number>;
  // What the plan's crafts may cost together, in golden eggs.
  craftBudget?: CraftBudget;
  // What the plan's launches may cost together, in gems.
  gemBudget?: number;
}

export async function optimizeFull(args: OptimizeArgs): Promise<OptimizerSolution> {
  const problem = planProblemOf(args);
  const solve = await loadHighs();
  // `report` returns the craft split the plan was judged on, so the card prints those counts.
  const { allocation, craftSplit, calendar } = solveWith(problem, solve, DEFAULT_TUNING, { report: true });
  // `PlanResult.calendar` is optional only for the arena's sake: `solveWith` returns one with every plan.
  if (!calendar) throw new Error('optimizer: a plan came back without a calendar');
  return solutionOf(problem, allocation, calendar, craftSplit);
}

// ---------------------------------------------------------------------------
// The request as the solver's problem
// ---------------------------------------------------------------------------

// The sleep window splits the horizon into waking seconds and nights per slot, and sleep and the event each expand
// the menu into variants (`sleep.ts`, `capacity.ts`). An option that cannot fly even once is dropped.
function planProblemOf(args: OptimizeArgs): NormalizedProblem {
  const { timeCapacityPerSlot: horizonSeconds, fuelByEggCapacity, fuelingRate, gemBudget } = args;
  const sleepSeconds = sleepSecondsOf(args.sleepSeconds);
  const wakeOffsetSeconds = wakeOffsetSecondsOf(args.wakeOffsetSeconds, sleepSeconds);
  const eventWindowSeconds = eventWindowSecondsOf(args.eventWindowSeconds);

  const menu = args.options.map(withFiniteFloor);
  const sleepMenu = [
    ...sleepVariants(menu, sleepSeconds),
    ...startVariants(menu, sleepSeconds, wakeOffsetSeconds, horizonSeconds),
  ];
  const capacity = sleepSeconds > 0 ? sleepCapacity(horizonSeconds, sleepSeconds, wakeOffsetSeconds) : undefined;

  const problem = normalizeProblem({
    // Doubling comes second, so a doubled launch keeps its sleep variant's nights and waking seconds.
    options: capacityVariants(sleepMenu, eventWindowSeconds),
    dag: args.recipeDag,
    targets: args.desiredArtifactNodeIds,
    fuelCapacity: args.fuelCapacity,
    fuelAxes: fuelByEggCapacity && [...fuelByEggCapacity].map(([egg, capacity]) => ({ egg, capacity })),
    timeCapacityPerSlot: capacity ? capacity.wakingSecondsPerSlot : horizonSeconds,
    ...(capacity && {
      nightsPerSlot: capacity.nightsPerSlot,
      sleep: { sleepSeconds, horizonSeconds, ...(wakeOffsetSeconds > 0 && { wakeOffsetSeconds }) },
    }),
    ...(eventWindowSeconds > 0 && { eventWindowSeconds }),
    ...(fuelingRate !== undefined && { fuelingRate }),
    slots: NUM_SLOTS,
    ownedStock: args.ownedStock,
    craftBudget: args.craftBudget,
    ...(gemBudget !== undefined && { gemBudget }),
  });
  return { ...problem, options: problem.options.filter(option => canFlyOnce(option, problem)) };
}

// `actualTime` is `max(rawTime, launch period)`, so an unusable launch period makes it NaN. A NaN period imposes no
// floor: the option keeps its raw duration, and is dropped only when that is not finite either.
function withFiniteFloor(option: LaunchOption): LaunchOption {
  return Number.isNaN(option.actualTime) && Number.isFinite(option.rawTime)
    ? { ...option, actualTime: option.rawTime }
    : option;
}

function canFlyOnce(option: LaunchOption, problem: NormalizedProblem): boolean {
  const nights = option.nights ?? 0;
  // Two launches take no waking time and are still launches: a short ship sent at bedtime, and one sent at T+0 in the
  // night that is back before the wake-up.
  const takesTime = option.actualTime > ZERO_TOL || nights > 0 || option.atStartSeconds !== undefined;
  return (
    takesTime &&
    option.actualTime <= problem.timeCapacityPerSlot &&
    nights <= (problem.nightsPerSlot ?? 0) &&
    problem.fuelAxes.every(axis => fuelCostOnAxis(option, axis) <= axis.capacity)
  );
}

// ---------------------------------------------------------------------------
// The solver's plan as a solution
// ---------------------------------------------------------------------------

// Slot loads and launch times come off the calendar the solver verified. Repacking the totals here could report an
// arrangement the solver never checked (`solver/SPEC.md` section 12).
function solutionOf(
  problem: NormalizedProblem,
  allocation: readonly number[],
  calendar: CalendarLaunch[][],
  craftSplit: CraftSplitReport | undefined
): OptimizerSolution {
  const { dag, ownedStock, sleep, eventWindowSeconds, fuelingRate } = problem;
  const { choiceHistory, choiceOf, supplyByItem, legendaryByItem, fuelUsed, fuelByEgg } = totalsOf(problem, allocation);

  const slots = slotSummariesOf(problem, calendar, choiceOf);
  const busiest = slots.reduce<SlotSummary | null>(
    (best, slot) => (best === null || slot.loadSeconds > best.loadSeconds ? slot : best),
    null
  );

  const perTarget = problem.targets.map((nodeId): TargetProbability => {
    // A leaf has no recipe, so none of its supply is crafted and its figure is drop-only. `craftSplit` is absent when
    // the judge could not re-derive the plan it chose, and the plan then reports no crafts.
    const expectedCrafts = dag.get(nodeId)?.isLeaf ? 0 : (craftSplit?.byTarget.get(nodeId) ?? 0);
    return { nodeId, expectedCrafts, ...craftsToProbability(expectedCrafts, legendaryByItem, [nodeId], dag) };
  });
  const primary = perTarget.at(0);

  return {
    bestProbability: primary?.bestProbability ?? 0,
    craftProbability: primary?.craftProbability ?? 0,
    dropProbability: primary?.dropProbability ?? 0,
    expectedCrafts: primary?.expectedCrafts ?? 0,
    fuelUsed,
    fuelByEgg,
    timeUnitsUsed: Math.round(busiest?.loadSeconds ?? 0),
    runningTimeSeconds: Math.round(busiest?.rawLoadSeconds ?? 0),
    ...(sleep && { sleepSeconds: sleep.sleepSeconds }),
    ...(sleep?.wakeOffsetSeconds !== undefined && { wakeOffsetSeconds: sleep.wakeOffsetSeconds }),
    ...(eventWindowSeconds !== undefined && { eventWindowSeconds }),
    ...(fuelingRate !== undefined && { fuelingRate }),
    slots: slots.length > 0 ? slots : undefined,
    choiceHistory,
    expectedDrops: [], // `finalizeSolutions` fills this in on the main thread.
    supplyByItem,
    ownedStock: new Map(ownedStock),
    recipeDag: dag,
    craftPrimal: craftSplit?.byNode ?? new Map<string, number>(),
    perTarget,
    // With no targets nothing was asked for, so this is 0 and not the empty product's 1.
    jointProbability: perTarget.length > 0 ? perTarget.reduce((joint, t) => joint * t.bestProbability, 1) : 0,
  };
}

// The plan's totals over all slots, with one `choiceHistory` entry per allocated option. `choiceOf` maps an option's
// index to its entry's.
function totalsOf({ options, ownedStock }: NormalizedProblem, allocation: readonly number[]) {
  const choiceHistory: LaunchSolution[] = [];
  const choiceOf = new Map<number, number>();
  let fuelUsed = 0;
  const supplyByItem = new Map<string, number>(ownedStock);
  const legendaryByItem = new Map<string, number>();
  const fuelByEgg = new Map<ei.Egg, number>();
  allocation.forEach((count, i) => {
    if (!(count > 0)) return;
    const option = options[i];
    fuelUsed += count * option.actualFuel;
    addScaled(supplyByItem, option.yieldVector, count);
    addScaled(legendaryByItem, option.legendaryYieldVector, count);
    addScaled(fuelByEgg, option.fuelByEgg, count);
    choiceOf.set(i, choiceHistory.length);
    choiceHistory.push({
      ship: option.ship,
      actualFuel: option.actualFuel,
      actualFuelByEgg: option.fuelByEgg,
      actualTime: option.actualTime,
      ...(option.nights !== undefined && { nights: option.nights }),
      ...(option.variant !== undefined && { variant: option.variant }),
      ...(option.atStartSeconds !== undefined && { atStartSeconds: option.atStartSeconds }),
      target: option.target ?? '',
      targetAfxId: option.targetAfxId,
      numShipsLaunched: count,
      supplyVector: option.supplyVector,
      legendarySupplyVector: option.legendaryYieldVector,
    });
  });
  return { choiceHistory, choiceOf, supplyByItem, legendaryByItem, fuelUsed, fuelByEgg };
}

function addScaled<K>(totals: Map<K, number>, perLaunch: ReadonlyMap<K, number>, count: number): void {
  for (const [key, amount] of perLaunch) totals.set(key, (totals.get(key) ?? 0) + count * amount);
}

function slotSummariesOf(
  { options, sleep }: NormalizedProblem,
  calendar: CalendarLaunch[][],
  choiceOf: ReadonlyMap<number, number>
): SlotSummary[] {
  if (calendar.every(launches => launches.length === 0)) return [];
  const sleepSeconds = sleep?.sleepSeconds ?? 0;
  const wakeOffset = sleep?.wakeOffsetSeconds ?? 0;
  const blockSecondsOf = (launch: CalendarLaunch) =>
    options[launch.option].atStartSeconds ?? launch.wakingSeconds + launch.nights * sleepSeconds;
  return calendar.map(launches => {
    const last = launches.at(-1);
    return {
      loadSeconds: last ? awakeFrom(last.launchAt + blockSecondsOf(last), sleepSeconds, wakeOffset) : 0,
      rawLoadSeconds: launches.reduce((total, launch) => total + options[launch.option].rawTime, 0),
      launches: launches.map(launch => {
        const choice = choiceOf.get(launch.option);
        // The solver's verifier holds the calendar to the allocation, count for count.
        if (choice === undefined)
          throw new Error(`optimizer: the calendar flies option ${launch.option}, never chosen`);
        return {
          choice,
          launchAt: launch.launchAt,
          ...(sleepSeconds > 0 && {
            nights: nightsFlown(launch.launchAt, options[launch.option].rawTime, sleepSeconds, wakeOffset),
          }),
        };
      }),
    };
  });
}

// The nights a ship launched at `launchAt` is in the air for: one per bedtime from its launch up to, not including, its
// landing `flightSeconds` later. A launch made during a night, as the plan's opening launches can be, counts that night
// too, however soon it lands. Bedtimes fall on the player's regular day, `wakeOffset` seconds ahead of the plan's clock
// (`solver/SPEC.md` section 17). The result can differ from the count the solver budgeted (`LaunchSolution.nights`),
// because the layout may move a launch (section 14).
export function nightsFlown(launchAt: number, flightSeconds: number, sleepSeconds: number, wakeOffset = 0): number {
  if (!(sleepSeconds > 0)) return 0;
  const bedtime = DAY_SECONDS - sleepSeconds;
  const at = launchAt + wakeOffset;
  const firstNight = Math.ceil((at - VERIFY_TOL_SECONDS - bedtime) / DAY_SECONDS);
  const lastNight = Math.ceil((at + flightSeconds - VERIFY_TOL_SECONDS - bedtime) / DAY_SECONDS) - 1;
  // A time within the slack below a wake-up counts as the wake-up, as the verifier counts it.
  const timeOfDay = at - Math.floor((at + VERIFY_TOL_SECONDS) / DAY_SECONDS) * DAY_SECONDS;
  const launchedAsleep = timeOfDay > bedtime + VERIFY_TOL_SECONDS && flightSeconds > 0 ? 1 : 0;
  return launchedAsleep + Math.max(0, lastNight - firstNight + 1);
}

// The first instant at or after `t` the player is awake: `t`, or the next wake-up when `t` is in a night. Both are in
// the plan's seconds.
function awakeFrom(t: number, sleepSeconds: number, wakeOffset: number): number {
  if (!(sleepSeconds > 0)) return t;
  const at = t + wakeOffset;
  const day = Math.floor((at + VERIFY_TOL_SECONDS) / DAY_SECONDS);
  const awake = at - day * DAY_SECONDS <= DAY_SECONDS - sleepSeconds + VERIFY_TOL_SECONDS;
  return awake ? t : (day + 1) * DAY_SECONDS - wakeOffset;
}
