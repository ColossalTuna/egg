// Preprocessing for the solver: the recipes below the targets, the launch budgets, and the menu's options filtered and
// merged into groups. See SPEC.md section 1.

import type { CapacityVariant, CraftBudget, LaunchOption, RecipeDAG } from '../types';
import {
  fuelCostOnAxis,
  normalizeProblem,
  padSecondsOf,
  type FuelAxis,
  type NormalizedProblem,
  type PlanProblem,
} from './types';
import { qOf } from '../objective';
import { daySchedule, windowShape, type DaySchedule, type WindowShape } from './days';

// Stand-ins for a bound no budget gives (SPEC.md section 2). `UNBOUNDED_PER_SLOT` also caps a mission so short that a
// slot could fly over a million of them: every plan carries a calendar that lists each launch.
const UNBOUNDED_GROUP = 1e9;
export const UNBOUNDED_PER_SLOT = 1e6;

// Fuelings shorter than this many seconds are read as none by the pad's rows and reserve (SPEC.md section 18).
export const PAD_LEVEL_FLOOR = 2 ** -10;

// Options that draw the same budgets and drop the same items, merged.
export interface Group {
  // What one launch draws: a fraction of each fuel budget (parallel to `Model.fuelAxes`), of the gem budget (0 without
  // one) and of one slot's time.
  fuelFractions: number[];
  gemFraction: number;
  timeFraction: number;
  timeSeconds: number;
  // Sleep windows each launch flies through (SPEC.md section 9).
  nights: number;
  // The capacity it flies at (SPEC.md section 11).
  variant: CapacityVariant;
  // Whether it goes up at T+0 in the night the plan starts in, and the most seconds from T+0 any member then holds its
  // slot; false and 0 for every other launch (SPEC.md section 17).
  atStart: boolean;
  atStartBlock: number;
  // Seconds the fueling pad takes to fuel one launch; 0 without a fueling rate (SPEC.md section 18).
  padSeconds: number;
  yieldByItem: number[]; // per launch, parallel to `Model.items`
  legendaryByTarget: number[]; // per launch, parallel to `Model.sortedTargets`
  // The most launches the budgets allow over the whole plan.
  cap: number;
  // Option indices, cheapest first. The plan launches `members[0]`.
  members: number[];
  // For a doubled group, the normal group that flies its launches when the layout cannot start them inside the 2x
  // window. -1 for a normal group, and when the menu has no such flight at 1x: the layout then drops the launch.
  // SPEC.md section 13.
  twin: number;
  // The group that flies its launches as an `event` or an `overhang` when they go up inside the 2x window; -1 where
  // there is none (SPEC.md section 16).
  copy: Record<DoubledVariant, number>;
}

export type DoubledVariant = Exclude<CapacityVariant, 'normal'>;

// The problem's launch budgets, with the absent ones filled in.
interface Budgets {
  slots: number;
  fuelAxes: readonly FuelAxis[];
  timeCapacitySeconds: number; // per slot
  gemBudget: number; // over every launch; Infinity without one
  nightsPerSlot: number; // whole sleep windows; 0 without a sleep window
  // The day the nights are cut from; null without a sleep window (SPEC.md section 10).
  day: DaySchedule | null;
  // Seconds of the 2x window left at the plan's start; 0 without one (SPEC.md section 11).
  eventWindowSeconds: number;
  // The 2x window as the window rows read it (`eventWindowShape`): the waking seconds and whole nights before its last
  // waking instant, that instant, and the part of that instant's waking window before it. SPEC.md sections 14 and 17.
  eventWindowBudget: number;
  eventWindowNights: number;
  eventWindowLatest: number;
  eventWindowPartial: number;
  // Seconds before its close that the window rows and the layout read the 2x window as closing (`windowPadReserve`).
  eventWindowPadReserve: number;
  // Eggs a second the fueling pad moves; 0 without one, when fueling takes no time (SPEC.md section 18).
  fuelingRate: number;
}

export interface Model extends Budgets {
  sortedTargets: string[]; // by node id
  requestedOrder: number[]; // per sorted target, its index in the caller's list
  craftables: string[];
  items: string[]; // every ingredient of a craftable
  // items x craftables: what one craft consumes of each item, less what it produces.
  consRows: number[][];
  // Per craftable, its ingredients; `childCraft` is the child's own craft column, -1 when it is not crafted.
  craftChildren: { itemIdx: number; childCraft: number }[][];
  baseInventoryByItem: number[];
  Qs: number[]; // per sorted target, `qOf` its legendary craft probability
  targetCraftIdx: number[]; // craft column per target; -1 when not craftable
  // Upper bound per craft column; Infinity where nothing bounds it.
  craftCaps: number[];
  craftPrices: number[];
  craftBudgetCapacity: number;
  groups: Group[];
}

type Entry = [string, number];

// One option that fits the budgets, before merging.
interface Candidate extends Omit<Group, 'yieldByItem' | 'legendaryByTarget' | 'members' | 'twin' | 'copy'> {
  index: number;
  cost: number;
  rawTime: number;
  yieldEntries: Entry[]; // sorted by item id
  legendaryEntries: Entry[]; // sorted by target id
}

// What a cost, price or quantity has to be; any other number is malformed.
function isAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

// Orders the variants in the group key, and lists the valid ones.
const VARIANT_RANK: Readonly<Record<CapacityVariant, number>> = { normal: 0, event: 1, overhang: 2 };

function cmpEntries(a: Entry[], b: Entry[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i][0] !== b[i][0]) return a[i][0] < b[i][0] ? -1 : 1;
    if (a[i][1] !== b[i][1]) return a[i][1] - b[i][1];
  }
  return a.length - b.length;
}

// Per axis: options that cost the same fuel in total but draw it from different eggs must not merge.
function cmpFractions(a: number[], b: number[]): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// Plain subtraction gives NaN for two equal infinities.
function cmpNumber(a: number, b: number): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

// The group key: options that compare equal merge. It holds every number a row reads, so two options that spend
// different budgets, or drop different items, stay apart.
function cmpKey(a: Candidate, b: Candidate): number {
  const fuel = cmpFractions(a.fuelFractions, b.fuelFractions);
  if (fuel !== 0) return fuel;
  if (a.gemFraction !== b.gemFraction) return a.gemFraction - b.gemFraction;
  if (a.timeFraction !== b.timeFraction) return a.timeFraction - b.timeFraction;
  if (a.nights !== b.nights) return a.nights - b.nights;
  // An `event` and an `overhang` copy of one launch have every other number in common.
  if (a.variant !== b.variant) return VARIANT_RANK[a.variant] - VARIANT_RANK[b.variant];
  if (a.atStart !== b.atStart) return a.atStart ? 1 : -1;
  // Two fuel amounts an ulp apart can share a fraction and still take different times to fuel.
  if (a.padSeconds !== b.padSeconds) return a.padSeconds - b.padSeconds;
  return cmpEntries(a.yieldEntries, b.yieldEntries) || cmpEntries(a.legendaryEntries, b.legendaryEntries);
}

interface Recipes {
  craftables: string[];
  craftIndex: ReadonlyMap<string, number>;
  items: string[];
  itemIndex: ReadonlyMap<string, number>;
}

// The unit price of crafting `id`, 0 without a craft budget; null when the budget holds no valid price for it.
function craftPriceOf(id: string, budget: CraftBudget | undefined): number | null {
  if (!budget) return 0;
  const price = budget.unitPrices.get(id);
  return price !== undefined && isAmount(price) ? price : null;
}

// The craftables at or below the targets, in first-visit order, and their ingredients. A node with no ingredient, or
// with no valid price under a craft budget, is not crafted: an ingredient-less recipe would leave its craft column
// unbounded, and a missing price does not mean a free craft. As a target it is scored on its drops alone, and as an
// ingredient it comes only from drops and stock. SPEC.md section 1.
function recipesOf(problem: NormalizedProblem, targets: readonly string[]): Recipes {
  const { dag } = problem;
  const craftables: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = dag.get(id);
    if (!node) return;
    const hasIngredient = node.children.some(child => child.qty > 0);
    if (!node.isLeaf && hasIngredient && craftPriceOf(id, problem.craftBudget) !== null) craftables.push(id);
    for (const child of node.children) visit(child.nodeId);
  };
  for (const t of targets) visit(t);

  const items = [...new Set(craftables.flatMap(id => dag.get(id)!.children.map(child => child.nodeId)))];
  return {
    craftables,
    craftIndex: new Map(craftables.map((id, i) => [id, i])),
    items,
    itemIndex: new Map(items.map((id, i) => [id, i])),
  };
}

// An upper bound on each craft column. It counts every group at its cap and gives each parent all of an ingredient they
// share, so it over-states supply and cuts off no plan (SPEC.md section 2).
function craftUpperBounds(
  dag: RecipeDAG,
  targets: readonly string[],
  { craftables, craftIndex, items, itemIndex }: Recipes,
  baseInventoryByItem: readonly number[],
  groups: readonly Group[]
): number[] {
  const dropped = items.map((_, i) => {
    let total = baseInventoryByItem[i];
    for (const grp of groups) total += grp.yieldByItem[i] * grp.cap;
    return total;
  });

  // Children before parents. Reversing the first-visit order does not give that: when two targets share an ingredient,
  // the second target is visited after it.
  const order: number[] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const child of dag.get(id)?.children ?? []) visit(child.nodeId);
    const idx = craftIndex.get(id);
    if (idx !== undefined) order.push(idx);
  };
  for (const t of targets) visit(t);

  const caps = new Array<number>(craftables.length).fill(Infinity);
  for (const idx of order) {
    let bound = Infinity;
    for (const child of dag.get(craftables[idx])!.children) {
      if (!(child.qty > 0)) continue;
      let supply = dropped[itemIndex.get(child.nodeId)!];
      const producer = craftIndex.get(child.nodeId);
      if (producer !== undefined) supply += caps[producer];
      const limit = supply / child.qty;
      if (limit < bound) bound = limit;
    }
    caps[idx] = bound;
  }
  return caps;
}

// The wall-clock seconds one launch holds its slot for: its waking seconds and the nights it flies through.
export function blockSeconds(seconds: number, nights: number, day: DaySchedule | null): number {
  return day === null ? seconds : seconds + nights * day.sleepSeconds;
}

// The most `event` launches of `seconds` waking seconds and `nights` nights that one slot's window rows admit (SPEC.md
// section 14).
export function eventLaunches(seconds: number, nights: number, budgets: Budgets): number {
  return Math.min(
    seconds > 0 ? maxLaunches(budgets.eventWindowBudget, seconds) : UNBOUNDED_PER_SLOT,
    nights > 0 ? Math.floor(budgets.eventWindowNights / nights) : UNBOUNDED_PER_SLOT
  );
}

// The most launches of `unitCost` that fit `capacity`, to within an ulp. `Math.floor` of the quotient alone can come
// out one launch short, so the next count is checked as the row checks it, by its product.
export function maxLaunches(capacity: number, unitCost: number): number {
  const n = Math.floor(capacity / unitCost);
  return (n + 1) * unitCost <= capacity ? n + 1 : n;
}

// Whether the rows alone bound how often this group flies in a slot. When they do not, its bound is a stand-in, which
// taking on another group's launches could exceed (SPEC.md section 1). The slot row bounds a group with a duration, the
// night row one that spends a night, and the overhang and start rows hold theirs to one launch a slot.
export function boundsFollowFromRows(grp: Group, budgets: Budgets): boolean {
  if (grp.timeSeconds > 0 && maxLaunches(budgets.timeCapacitySeconds, grp.timeSeconds) <= UNBOUNDED_PER_SLOT) {
    return true;
  }
  if (grp.variant === 'overhang' || grp.atStart) return true;
  return grp.nights > 0 && Math.floor(budgets.nightsPerSlot / grp.nights) <= UNBOUNDED_PER_SLOT;
}

// `taker` dominates `given` when every launch of `given` could fly as a `taker` in the same slot: it draws no more of
// any budget, drops at least as much of everything, and is strictly better somewhere. Compared exactly, because a
// tolerance would make the relation intransitive. See SPEC.md section 1.
function dominates(taker: Group, given: Group): boolean {
  // Across variants a doubled copy would prune its own 1x twin, though the window rows cap how often the copy may fly
  // (SPEC.md section 11). A launch at T+0 likewise spends the start row, which a later one does not (section 17).
  if (taker.variant !== given.variant) return false;
  if (taker.atStart !== given.atStart) return false;
  if (taker.timeSeconds > given.timeSeconds) return false;
  // An overnight variant charges fewer waking seconds than its daytime twin and would otherwise prune it.
  if (taker.nights > given.nights) return false;
  if (taker.padSeconds > given.padSeconds) return false;
  let strict =
    taker.timeSeconds < given.timeSeconds || taker.nights < given.nights || taker.padSeconds < given.padSeconds;
  if (taker.gemFraction > given.gemFraction) return false;
  if (taker.gemFraction < given.gemFraction) strict = true;
  // Every fuel axis on its own: drawing less of one egg does not make up for drawing more of another.
  for (let a = 0; a < taker.fuelFractions.length; a++) {
    if (taker.fuelFractions[a] > given.fuelFractions[a]) return false;
    if (taker.fuelFractions[a] < given.fuelFractions[a]) strict = true;
  }
  for (let i = 0; i < taker.yieldByItem.length; i++) {
    if (taker.yieldByItem[i] < given.yieldByItem[i]) return false;
    if (taker.yieldByItem[i] > given.yieldByItem[i]) strict = true;
  }
  for (let t = 0; t < taker.legendaryByTarget.length; t++) {
    if (taker.legendaryByTarget[t] < given.legendaryByTarget[t]) return false;
    if (taker.legendaryByTarget[t] > given.legendaryByTarget[t]) strict = true;
  }
  return strict;
}

// Each group is tested against the whole menu, pruned groups included, so the result does not depend on their order.
// `dominates` is a strict partial order, so every pruned group has a dominator that is kept.
function pruneDominated(groups: readonly Group[], budgets: Budgets): Group[] {
  return groups.filter(
    given => !groups.some(taker => taker !== given && boundsFollowFromRows(taker, budgets) && dominates(taker, given))
  );
}

// Whether `b` is the same flight as `a` with every drop `factor` times as large. Doubling is exact in floating point,
// so this tests equality.
function sameFlight(a: Group, b: Group, factor: number): boolean {
  const same = (x: readonly number[], y: readonly number[], f: number) =>
    x.length === y.length && x.every((v, i) => v * f === y[i]);
  return (
    a.timeSeconds === b.timeSeconds &&
    a.nights === b.nights &&
    a.atStart === b.atStart &&
    a.padSeconds === b.padSeconds &&
    a.gemFraction === b.gemFraction &&
    same(a.fuelFractions, b.fuelFractions, 1) &&
    same(a.yieldByItem, b.yieldByItem, factor) &&
    same(a.legendaryByTarget, b.legendaryByTarget, factor)
  );
}

// Sets `twin` on every doubled group in `kept`: the same flight at 1x or, when dominance pruned that, the first kept
// normal group that dominates it. No menu from `capacityVariants` reaches the second case, but a caller's own menu can
// (SPEC.md section 13).
function linkTwins(all: readonly Group[], kept: readonly Group[], budgets: Budgets): void {
  for (const grp of kept) {
    if (grp.variant === 'normal') continue;
    const twin = all.find(other => other.variant === 'normal' && sameFlight(other, grp, 2));
    if (twin === undefined) continue;
    const own = kept.indexOf(twin);
    grp.twin =
      own >= 0
        ? own
        : kept.findIndex(
            taker => taker.variant === 'normal' && boundsFollowFromRows(taker, budgets) && dominates(taker, twin)
          );
  }
}

// The kept group that flies `kept[g]`'s launches as `variant`, or -1 (SPEC.md section 16). A doubled group's is the
// same flight in the other doubled variant. A normal group's is its own doubled copy or, when that was not kept, the
// first kept group that dominates the copy it would have had. That one need not pass `boundsFollowFromRows`, since it
// is used only after the MILP.
function copyOf(kept: readonly Group[], g: number, variant: DoubledVariant): number {
  const grp = kept[g];
  if (grp.variant === variant) return g;
  const factor = grp.variant === 'normal' ? 2 : 1;
  const own = kept.findIndex(other => other.variant === variant && sameFlight(grp, other, factor));
  if (own >= 0 || grp.variant !== 'normal') return own;
  const wouldBe: Group = {
    ...grp,
    variant,
    yieldByItem: grp.yieldByItem.map(y => 2 * y),
    legendaryByTarget: grp.legendaryByTarget.map(y => 2 * y),
  };
  return kept.findIndex(other => other.variant === variant && dominates(other, wouldBe));
}

// Sets `copy` on every kept group.
function linkCopies(kept: readonly Group[]): void {
  kept.forEach((grp, g) => {
    grp.copy = { event: copyOf(kept, g, 'event'), overhang: copyOf(kept, g, 'overhang') };
  });
}

// How long before its close the window rows and the layout read the 2x window as closing, under a sleep window: the
// shortest fueling of any doubled option, at most a quarter of the window, and 0 without the fueling pad. A window that
// closes at a wake-up, as a 48-hour one does from a wake-up, otherwise has every slot's last doubled launch go up at
// that instant, when the pad can send only one. SPEC.md section 18.
function windowPadReserve(problem: NormalizedProblem, window: number): number {
  let least = Infinity;
  for (const opt of problem.options) {
    const pad = padSecondsOf(opt, problem.fuelingRate);
    if ((opt.variant ?? 'normal') !== 'normal' && pad >= PAD_LEVEL_FLOOR && pad < least) least = pad;
  }
  return Number.isFinite(least) ? Math.min(least, window / 4) : 0;
}

// The 2x window's `windowShape`, for a window of `window` seconds from the plan's start.
function eventWindowShape(window: number, day: DaySchedule | null): WindowShape {
  if (day === null) return { latest: window, nights: 0, waking: window, partial: window };
  // Closing before the first wake-up, it holds nothing but the launches at T+0 (SPEC.md section 17).
  if (window < day.firstNightSeconds) return { latest: 0, nights: 0, waking: 0, partial: 0 };
  return windowShape(window - day.firstNightSeconds, day.wakingSeconds, day.wakeOffsetSeconds);
}

function budgetsOf(problem: NormalizedProblem): Budgets {
  const nightsPerSlot = problem.nightsPerSlot ?? 0;
  const day = problem.sleep ? daySchedule(problem.sleep, problem.timeCapacityPerSlot, nightsPerSlot) : null;
  const eventWindowSeconds = problem.eventWindowSeconds ?? 0;
  const eventWindowPadReserve = day === null ? 0 : windowPadReserve(problem, eventWindowSeconds);
  const shape = eventWindowShape(eventWindowSeconds - eventWindowPadReserve, day);
  return {
    slots: problem.slots,
    fuelAxes: problem.fuelAxes,
    timeCapacitySeconds: problem.timeCapacityPerSlot,
    gemBudget: problem.gemBudget ?? Infinity,
    nightsPerSlot,
    day,
    eventWindowSeconds,
    eventWindowBudget: shape.waking,
    eventWindowNights: shape.nights,
    eventWindowLatest: shape.latest,
    eventWindowPartial: shape.partial,
    eventWindowPadReserve,
    fuelingRate: problem.fuelingRate ?? 0,
  };
}

// An empty budget affords nothing that draws on it.
function fractionOf(cost: number, budget: number): number {
  if (!(cost > 0)) return 0;
  return budget > 0 ? cost / budget : Infinity;
}

function launchesWithin(budget: number, cost: number): number {
  return cost > 0 ? maxLaunches(budget, cost) : UNBOUNDED_GROUP;
}

// `opt` as a candidate, or null when no plan may fly it: a number in it is malformed, a budget has no room for even one
// launch, or it drops nothing the targets need.
function candidateOf(
  opt: LaunchOption,
  index: number,
  budgets: Budgets,
  targets: readonly string[],
  itemIndex: ReadonlyMap<string, number>
): Candidate | null {
  const { slots, fuelAxes, timeCapacitySeconds, gemBudget, nightsPerSlot, day } = budgets;

  // Checked first, because a malformed number passes the budget tests below: `NaN > 1` is false, and a negative cost
  // buys budget back.
  const fuelCosts = fuelAxes.map(ax => fuelCostOnAxis(opt, ax));
  if (![opt.actualFuel, opt.actualTime, ...fuelCosts].every(isAmount)) return null;
  // Per-egg axes name every egg the player has a budget for, so an option that burns any other is dropped.
  if (fuelAxes.every(ax => ax.egg !== null)) {
    for (const [egg, amount] of opt.fuelByEgg) {
      if (!(amount <= 0) && !fuelAxes.some(ax => ax.egg === egg)) return null;
    }
  }
  const gemCapped = Number.isFinite(gemBudget);
  if (gemCapped && !isAmount(opt.cost)) return null;
  const gemCost = gemCapped ? opt.cost : 0;

  const timeFraction = timeCapacitySeconds > 0 ? opt.actualTime / timeCapacitySeconds : Infinity;
  if (timeFraction > 1) return null;
  // Without a sleep window a launch is fueled after T+0 and has to fly within the slot after that (SPEC.md section 18).
  const padSeconds = padSecondsOf(opt, budgets.fuelingRate);
  if (day === null && padSeconds > 0 && opt.actualTime + padSeconds > timeCapacitySeconds) return null;
  const nights = opt.nights ?? 0;
  if (!Number.isInteger(nights) || nights < 0 || nights > nightsPerSlot) return null;

  const window = budgets.eventWindowSeconds;
  const variant = opt.variant ?? 'normal';
  if (!Object.prototype.hasOwnProperty.call(VARIANT_RANK, variant)) return null;
  // Without a window, no row would limit how often a doubled option flies.
  if (variant !== 'normal' && !(window > 0)) return null;
  // An `event` launch has to end by the window's last waking instant (SPEC.md section 14).
  if (variant === 'event' && (opt.actualTime > budgets.eventWindowBudget || nights > budgets.eventWindowNights)) {
    return null;
  }

  // Launches at T+0 exist only when the plan starts in the night, and have to be back by the horizon (SPEC.md section
  // 17).
  const firstNight = day?.firstNightSeconds ?? 0;
  const atStart = opt.atStartSeconds !== undefined;
  const atStartBlock = opt.atStartSeconds ?? 0;
  if (atStart) {
    if (day === null || !(firstNight > 0) || !(atStartBlock >= 0) || atStartBlock > day.planHorizonSeconds) return null;
    // T+0 is inside any 2x window, so the game doubles this launch, and flying it at 1x would be a fault (section 16).
    if (variant === 'normal' && window > 0) return null;
  }
  // A window that closes before the first wake-up holds only the launch at T+0, which is its slot's last doubled one:
  // an `overhang`.
  if (window < firstNight && (variant === 'event' || (variant === 'overhang' && !atStart))) return null;

  const yieldEntries: Entry[] = [];
  for (const [item, qty] of opt.yieldVector) {
    if (!(qty > 0) || !itemIndex.has(item)) continue;
    if (!Number.isFinite(qty)) return null;
    yieldEntries.push([item, qty]);
  }
  yieldEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const legendaryEntries: Entry[] = [];
  for (const t of targets) {
    const qty = opt.legendaryYieldVector.get(t) ?? 0;
    if (!(qty > 0)) continue;
    if (!Number.isFinite(qty)) return null;
    legendaryEntries.push([t, qty]);
  }
  if (yieldEntries.length === 0 && legendaryEntries.length === 0) return null;

  const cap = Math.min(
    ...fuelCosts.map((cost, a) => launchesWithin(fuelAxes[a].capacity, cost)),
    launchesWithin(gemBudget, gemCost),
    launchesWithin(slots * timeCapacitySeconds, opt.actualTime),
    nights > 0 ? Math.floor((slots * nightsPerSlot) / nights) : UNBOUNDED_GROUP,
    variant === 'event' && (opt.actualTime > 0 || nights > 0)
      ? slots * eventLaunches(opt.actualTime, nights, budgets)
      : UNBOUNDED_GROUP,
    variant === 'overhang' || atStart ? slots : UNBOUNDED_GROUP
  );
  if (!(cap >= 1)) return null;

  return {
    index,
    fuelFractions: fuelCosts.map((cost, a) => fractionOf(cost, fuelAxes[a].capacity)),
    gemFraction: fractionOf(gemCost, gemBudget),
    timeFraction,
    timeSeconds: opt.actualTime,
    nights,
    variant,
    atStart,
    atStartBlock,
    padSeconds,
    yieldEntries,
    legendaryEntries,
    cap,
    cost: Number.isFinite(opt.cost) ? opt.cost : Infinity,
    rawTime: Number.isFinite(opt.rawTime) ? opt.rawTime : Infinity,
  };
}

// The member a merged group launches: the lowest gem cost, then the fewest budgeted seconds, then the shortest raw
// duration, then the first on the menu.
function cmpMembers(a: Candidate, b: Candidate): number {
  return (
    cmpNumber(a.cost, b.cost) ||
    cmpNumber(a.timeSeconds, b.timeSeconds) ||
    cmpNumber(a.rawTime, b.rawTime) ||
    a.index - b.index
  );
}

function mergeCandidates(candidates: Candidate[], targets: readonly string[], items: readonly string[]): Group[] {
  candidates.sort((a, b) => cmpKey(a, b) || a.index - b.index);
  const merged: Candidate[][] = [];
  candidates.forEach((cand, i) => {
    if (i > 0 && cmpKey(candidates[i - 1], cand) === 0) merged[merged.length - 1].push(cand);
    else merged.push([cand]);
  });
  return merged.map(members => {
    members.sort(cmpMembers);
    // Members merge on fractions, which raw costs an ulp apart can share. The seconds and the cap are those of the
    // member that flies, so the plan stays within what that option itself allows (SPEC.md section 1).
    const [flown] = members;
    const yields = new Map(flown.yieldEntries);
    const legendaries = new Map(flown.legendaryEntries);
    return {
      fuelFractions: flown.fuelFractions,
      gemFraction: flown.gemFraction,
      timeFraction: flown.timeFraction,
      timeSeconds: flown.timeSeconds,
      nights: flown.nights,
      variant: flown.variant,
      atStart: flown.atStart,
      atStartBlock: Math.max(...members.map(m => m.atStartBlock)),
      padSeconds: flown.padSeconds,
      yieldByItem: items.map(item => yields.get(item) ?? 0),
      legendaryByTarget: targets.map(t => legendaries.get(t) ?? 0),
      cap: flown.cap,
      members: members.map(m => m.index),
      twin: -1,
      copy: { event: -1, overhang: -1 },
    };
  });
}

export function buildModel(raw: PlanProblem): Model {
  const problem = normalizeProblem(raw);
  const { dag, targets: requested } = problem;

  // Sorted so that the model, and with it a node-limited search, does not depend on the order the caller lists the
  // targets in.
  const requestedOrder = requested.map((_, i) => i).sort((a, b) => (requested[a] < requested[b] ? -1 : 1));
  const targets = requestedOrder.map(i => requested[i]);

  const recipes = recipesOf(problem, targets);
  const { craftables, craftIndex, items, itemIndex } = recipes;

  const consRows = items.map(() => new Array<number>(craftables.length).fill(0));
  craftables.forEach((id, j) => {
    for (const child of dag.get(id)!.children) consRows[itemIndex.get(child.nodeId)!][j] += child.qty;
  });
  items.forEach((item, i) => {
    const producer = craftIndex.get(item);
    if (producer !== undefined) consRows[i][producer] -= 1;
  });

  const craftChildren = craftables.map(id =>
    dag
      .get(id)!
      .children.filter(child => child.qty > 0)
      .map(child => ({
        itemIdx: itemIndex.get(child.nodeId)!,
        childCraft: craftIndex.get(child.nodeId) ?? -1,
      }))
  );

  const baseInventoryByItem = items.map(item => {
    const quantity = problem.ownedStock.get(item) ?? 0;
    return isAmount(quantity) ? quantity : 0;
  });

  const budgets = budgetsOf(problem);
  const candidates: Candidate[] = [];
  problem.options.forEach((opt, index) => {
    const candidate = candidateOf(opt, index, budgets, targets, itemIndex);
    if (candidate !== null) candidates.push(candidate);
  });
  const groups = mergeCandidates(candidates, targets, items);
  const kept = pruneDominated(groups, budgets);
  linkTwins(groups, kept, budgets);
  linkCopies(kept);

  return {
    ...budgets,
    sortedTargets: targets,
    requestedOrder,
    craftables,
    items,
    consRows,
    craftChildren,
    baseInventoryByItem,
    Qs: targets.map(t => qOf(dag.get(t)?.legendaryCraftProbability ?? 0)),
    targetCraftIdx: targets.map(t => craftIndex.get(t) ?? -1),
    craftCaps: craftUpperBounds(dag, targets, recipes, baseInventoryByItem, kept),
    craftPrices: craftables.map(id => craftPriceOf(id, problem.craftBudget)!),
    craftBudgetCapacity: problem.craftBudget ? problem.craftBudget.capacity : Infinity,
    groups: kept,
  };
}
