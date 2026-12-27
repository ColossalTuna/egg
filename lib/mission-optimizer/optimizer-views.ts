// Flat display helpers derived from an OptimizerSolution. The recipe-tree builders are in optimizer-tree.ts.

import type { ei, MissionType } from '../index';
import { formatProbability } from '../index';
import type { CraftChainMetrics, RecipeTreeNode } from './optimizer-tree';
import { DAY_SECONDS } from './solver/types';
import type {
  CapacityVariant,
  LaunchSolution,
  OptimizerSolution,
  SlotLaunch,
  SlotSummary,
  TargetProbability,
} from './types';

// Below 0.01% lib's `formatProbability` prints scientific notation ("1.5×10⁻⁶%"), so the odds are added.
export function formatProbabilityForDisplay(p: number): string {
  const text = formatProbability(p);
  if (!Number.isFinite(p) || p <= 0 || p >= 0.0001) return text;
  return `${text} (about 1 in ${Math.round(1 / p).toLocaleString('en-US')})`;
}

export interface MissionLegendaryRow {
  ship: MissionType;
  targetAfxId: ei.ArtifactSpec.Name;
  numShipsLaunched: number;
  legendaryDrops: number;
  // Flown at 2x capacity.
  doubled: boolean;
}

export interface TargetView {
  nodeId: string;
  name: string;
  iconUrl: string;
  perTarget: TargetProbability;
  pCraft: number; // legendary chance of one craft
  lambda: number; // expected legendary drops
  craftChainTree: RecipeTreeNode<CraftChainMetrics> | null;
  missionLegendarySources: MissionLegendaryRow[];
  dropDataIsSparse: boolean;
}

// Whether a `choiceHistory` entry flies at 2x capacity. Only the solver tells `event` and `overhang` apart
// (`CapacityVariant`), so every view folds them into one.
export function isDoubled(choice: { variant?: CapacityVariant }): boolean {
  return choice.variant === 'event' || choice.variant === 'overhang';
}

// What the player can tell two launches apart by: the mission, its target, its capacity and, unless `overnight` is
// undefined, whether it is in the air at bedtime. The views show that as one colored dot and not a number of nights, so
// a one-night and a two-night launch of a mission share a line.
function lineKey(choice: LaunchSolution, overnight: boolean | undefined): string {
  const key = `${choice.ship.shipType}|${choice.ship.durationType}|${choice.targetAfxId}|${isDoubled(choice)}`;
  return overnight === undefined ? key : `${key}|${overnight}`;
}

// `SlotLaunch.nights`, or the solver's own count for the launch when the solution carries none.
const flownNights = (solution: OptimizerSolution, launch: SlotLaunch): number =>
  launch.nights ?? solution.choiceHistory[launch.choice].nights ?? 0;

export interface LaunchLine {
  ship: MissionType;
  targetAfxId: ei.ArtifactSpec.Name;
  numShipsLaunched: number;
  // Whether these launches are in the air when the player goes to sleep. Always false on a plan made around the clock.
  // Absent on a line that totals both kinds.
  overnight?: boolean;
  doubled: boolean;
}

// The plan's launches totaled over the slots, one line per mission, target and capacity. `choiceHistory` can name one
// mission several times, for example as `event` and as `overhang`. `byOvernight` also splits a mission by whether its
// launches are in the air at bedtime; the ascension planner stages both kinds alike and turns it off. Sorted awake
// before overnight, then doubled before 1x, then by ship, duration and target.
export function launchTotals(solution: OptimizerSolution, { byOvernight = true } = {}): LaunchLine[] {
  const lines = new Map<string, LaunchLine>();
  const add = (choice: LaunchSolution, count: number, overnight: boolean | undefined) => {
    const key = lineKey(choice, overnight);
    const line = lines.get(key);
    if (line) line.numShipsLaunched += count;
    else
      lines.set(key, {
        ship: choice.ship,
        targetAfxId: choice.targetAfxId,
        numShipsLaunched: count,
        ...(overnight !== undefined && { overnight }),
        doubled: isDoubled(choice),
      });
  };
  // On a sleep-aware plan the launches are counted off the calendar, so the totals agree with the timeline. The calendar
  // has every launch of the plan exactly once.
  if (byOvernight && (solution.sleepSeconds ?? 0) > 0 && solution.slots) {
    for (const slot of solution.slots)
      for (const launch of slot.launches)
        add(solution.choiceHistory[launch.choice], 1, flownNights(solution, launch) > 0);
  } else {
    for (const choice of solution.choiceHistory) {
      if (choice.numShipsLaunched > 0)
        add(choice, choice.numShipsLaunched, byOvernight ? (choice.nights ?? 0) > 0 : undefined);
    }
  }
  return [...lines.values()].sort(
    (a, b) =>
      Number(a.overnight ?? false) - Number(b.overnight ?? false) ||
      Number(b.doubled) - Number(a.doubled) ||
      a.ship.shipType - b.ship.shipType ||
      a.ship.durationType - b.ship.durationType ||
      a.targetAfxId - b.targetAfxId
  );
}

// Launches bringing home fewer legendaries than this in all are left out of the sources.
const MIN_LISTED_LEGENDARY_DROPS = 0.0001;

// Where the legendaries of `rootId` come from, one row per mission, target and capacity.
export function computeMissionLegendaryRows(solution: OptimizerSolution, rootId: string): MissionLegendaryRow[] {
  const rows = new Map<string, MissionLegendaryRow>();
  for (const choice of solution.choiceHistory) {
    const key = lineKey(choice, undefined);
    const legendaryDrops = choice.numShipsLaunched * (choice.legendarySupplyVector.get(rootId) ?? 0);
    const row = rows.get(key);
    if (row) {
      row.numShipsLaunched += choice.numShipsLaunched;
      row.legendaryDrops += legendaryDrops;
    } else {
      rows.set(key, {
        ship: choice.ship,
        targetAfxId: choice.targetAfxId,
        numShipsLaunched: choice.numShipsLaunched,
        legendaryDrops,
        doubled: isDoubled(choice),
      });
    }
  }
  return [...rows.values()].filter(row => row.legendaryDrops > MIN_LISTED_LEGENDARY_DROPS);
}

// ---------------------------------------------------------------------------
// The per-slot timeline
// ---------------------------------------------------------------------------

// A run of consecutive launches the player cannot tell apart. `choice` is the first one's entry, and `launchAt` its
// launch time in seconds from the start of the plan.
export interface TimelineLaunchRow {
  kind: 'launch';
  choice: LaunchSolution;
  count: number;
  launchAt: number;
  doubled: boolean;
  // Whether these launches are in the air when the player goes to sleep.
  overnight: boolean;
}

// Where the 2x capacity event ends. Every row above it goes up inside the window, and no row below it does.
export interface TimelineWindowEndRow {
  kind: 'window-end';
  at: number;
}

export type TimelineRow = TimelineLaunchRow | TimelineWindowEndRow;

export interface SlotTimeline {
  rows: TimelineRow[];
  launchCount: number;
  // When the slot's last ship is back and, with sleep, the player is awake to collect it.
  endsAt: number;
}

export interface PlanTimeline {
  slots: SlotTimeline[];
}

// The plan's slots as the player flies them: every launch in order, one row per run, and a divider where the 2x capacity
// event ends. On a sleep-aware plan a run stops at the end of a day, so no row spans a night. The rows count every launch
// once and agree with `launchTotals`.
export function planTimeline(solution: OptimizerSolution): PlanTimeline {
  const byDay = (solution.sleepSeconds ?? 0) > 0;
  const window = solution.eventWindowSeconds ?? 0;
  return { slots: (solution.slots ?? []).map(slot => slotTimeline(solution, slot, byDay, window)) };
}

// A launch time as seconds since the player's last wake-up before the plan, so that days break at wake-ups
// (`solver/SPEC.md` section 17).
export const sinceWake = (solution: OptimizerSolution, launchAt: number) =>
  launchAt + (solution.wakeOffsetSeconds ?? 0);

function slotTimeline(solution: OptimizerSolution, slot: SlotSummary, byDay: boolean, window: number): SlotTimeline {
  const rows: TimelineRow[] = [];
  const windowEnd: TimelineWindowEndRow = { kind: 'window-end', at: window };
  // The window opens with the plan. The divider goes before the first launch after it closes, or under the slot's last
  // launch when there is none.
  let windowOpen = window > 0;
  // The run the next launch may join. The day is 0 throughout on a plan made around the clock.
  let run: { row: TimelineLaunchRow; key: string; day: number } | null = null;
  for (const launch of slot.launches) {
    if (windowOpen && launch.launchAt > window) {
      windowOpen = false;
      rows.push(windowEnd);
      run = null;
    }
    const day = byDay ? Math.floor(sinceWake(solution, launch.launchAt) / DAY_SECONDS) : 0;
    const choice = solution.choiceHistory[launch.choice];
    const overnight = flownNights(solution, launch) > 0;
    const key = lineKey(choice, overnight);
    if (run && run.key === key && run.day === day) run.row.count++;
    else {
      const row: TimelineLaunchRow = {
        kind: 'launch',
        choice,
        count: 1,
        launchAt: launch.launchAt,
        doubled: isDoubled(choice),
        overnight,
      };
      rows.push(row);
      run = { row, key, day };
    }
  }
  if (windowOpen && slot.launches.length > 0) rows.push(windowEnd);

  return { rows, launchCount: slot.launches.length, endsAt: slot.loadSeconds };
}
