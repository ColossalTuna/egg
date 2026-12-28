// Lays a solved plan out as the calendar it is returned with: per slot, its launches in order, each at a launch time
// the verifier checks.
// - Without a sleep window a slot's launches go back to back, doubled ones first, and all fit (SPEC.md section 12).
// - With one, each slot is laid out on the player's days (`layout-slot.ts`, SPEC.md section 10), and launches that do
//   not fit are trimmed, the judge choosing which. A doubled launch that misses the 2x window flies at 1x (section 13).
// - In both cases every launch that goes up inside the 2x window is flown doubled (section 16).
// - With a fueling rate, the calendar is then re-timed on the fueling pad (`layout-pad.ts`, section 18).

import type { CapacityVariant, LaunchOption } from '../types';
import type { DaySchedule } from './days';
import { DraftPlan, bestOf, labelInsideWindow, type Judge, type SavedPlan } from './layout-draft';
import { retimeOnPad, type GroupLaunch } from './layout-pad';
import {
  ALTERNATIVE_LAYOUT_LIMITS,
  LAYOUT_LIMITS,
  LAYOUT_TOL,
  blockOf,
  compact,
  foldable,
  layOutSlot,
  wakingFrom,
  type ClassLaunch,
  type LaidSlot,
  type SlotAttempt,
  type SlotContext,
  type SlotOrder,
} from './layout-slot';
import { nCol, type Layout } from './milp';
import type { DoubledVariant, Model } from './model';
import { DAY_SECONDS, type CalendarLaunch, type LayoutStats, type MilpSolve, type SleepWindow } from './types';
import { VERIFY_TOL_SECONDS, slotFault, type TimedLaunch } from './verify';

// What a slot's timeline is verified against, in the plan's own seconds. Without a sleep window: no sleep, and the
// slot's seconds as the horizon.
export function timelineOf(model: Model): SleepWindow {
  const { day } = model;
  if (day === null) return { sleepSeconds: 0, horizonSeconds: model.timeCapacitySeconds };
  const wakeOffsetSeconds = day.firstNightSeconds > 0 ? DAY_SECONDS - day.firstNightSeconds : day.wakeOffsetSeconds;
  return {
    sleepSeconds: day.sleepSeconds,
    horizonSeconds: day.planHorizonSeconds,
    ...(wakeOffsetSeconds > 0 && { wakeOffsetSeconds }),
  };
}

// What laying a plan out reads throughout. `layout` is the MILP's column layout, which holds the duration classes.
interface PlanContext {
  model: Model;
  layout: Layout;
  plan: DraftPlan;
  // Per class, whether it flies doubled, and whether it is an `overhang`.
  doubled: readonly boolean[];
  overhang: readonly boolean[];
  // The 2x window the slots are laid out against, in the plan's own seconds; 0 for none.
  window: number;
  // How far a `ClassLaunch.launchAt` is ahead of the plan's own time (`planAt`).
  shift: number;
  sleep: SleepWindow;
  verify: typeof slotFault;
}

// The same with a sleep window.
interface DaysContext extends PlanContext, SlotContext {}

// The launch time the calendar carries. The window is compared with this value everywhere, as the verifier does.
const planAt = (l: ClassLaunch, ctx: PlanContext) => l.launchAt - ctx.shift;

const goesUpInside = (l: ClassLaunch, ctx: PlanContext) => ctx.window > 0 && planAt(l, ctx) <= ctx.window + LAYOUT_TOL;

function faultOf(launches: readonly ClassLaunch[], ctx: PlanContext): string | null {
  const { layout } = ctx;
  const timed = launches.map(
    (l): TimedLaunch => ({
      launchAt: planAt(l, ctx),
      wakingSeconds: layout.classSeconds[l.cls],
      nights: layout.classNights[l.cls],
      doubled: ctx.doubled[l.cls],
      ...(layout.classAtStart[l.cls] && { atStartSeconds: layout.classAtStartBlock[l.cls] }),
    })
  );
  return ctx.verify(timed, ctx.sleep, ctx.window);
}

function assertVerifies(launches: readonly ClassLaunch[], slot: string, ctx: PlanContext): void {
  const fault = faultOf(launches, ctx);
  if (fault !== null) throw new Error(`layout: ${slot}: ${fault}`);
}

// Doubled launches first, the `event` ones before the slot's one `overhang`: the order that makes the window rows exact
// without a sleep window (SPEC.md section 11).
const VARIANT_ORDER: Readonly<Record<CapacityVariant, number>> = { event: 0, overhang: 1, normal: 2 };

const byVariant = (layout: Layout) => (a: number, b: number) =>
  VARIANT_ORDER[layout.classVariant[a]] - VARIANT_ORDER[layout.classVariant[b]];

// The launches of each class the MILP put in each slot. The class rows tie these to the group totals, so the two agree
// after rounding. If they ever do not, a slot launch with no group behind it is taken off the latest slot, and a group
// launch with no slot is dropped.
function slotDemand(columnValues: Float64Array, { model, layout, plan }: PlanContext): number[][] {
  const demand = Array.from({ length: model.slots }, (_, k) =>
    Array.from({ length: layout.classes }, (_, c) => {
      const v = columnValues[nCol(layout, c, k)];
      return Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    })
  );
  for (let c = 0; c < layout.classes; c++) {
    let slotTotal = demand.reduce((total, counts) => total + counts[c], 0);
    const groupTotal = plan.groupsOf[c].reduce((total, g) => total + plan.counts[g], 0);
    for (let k = model.slots - 1; k >= 0 && slotTotal > groupTotal; k--) {
      const cut = Math.min(demand[k][c], slotTotal - groupTotal);
      demand[k][c] -= cut;
      slotTotal -= cut;
    }
    for (let i = slotTotal; i < groupTotal; i++) plan.drop([c]);
  }
  return demand;
}

// Without a sleep window, the same launches re-dealt so the busiest slot finishes sooner. The MILP only sorts slots by
// load, so it can hand back three 10-hour launches as one slot of 30 hours (SPEC.md section 12). Doubled launches are
// dealt first, then the longest, each to the lightest slot that keeps every row the MILP's slots kept, ties to the
// lower slot. The MILP's split stands unless this one's busiest slot is strictly lighter.
function balance(demand: number[][], { model, layout }: PlanContext): number[][] {
  const loadOf = (counts: readonly number[]) => counts.reduce((a, n, c) => a + n * layout.classSeconds[c], 0);
  const variantFirst = byVariant(layout);
  const order = layout.classSeconds
    .map((_, c) => c)
    .filter(c => demand.some(counts => counts[c] > 0))
    .sort((a, b) => variantFirst(a, b) || layout.classSeconds[b] - layout.classSeconds[a] || a - b);
  const slots = demand.map(() => ({
    counts: new Array<number>(layout.classes).fill(0),
    seconds: 0,
    nights: 0,
    eventSeconds: 0,
    overhangs: 0,
  }));
  for (const c of order) {
    const seconds = layout.classSeconds[c];
    const nights = layout.classNights[c];
    const eventSeconds = layout.classVariant[c] === 'event' ? seconds : 0;
    const overhangs = layout.classVariant[c] === 'overhang' ? 1 : 0;
    for (let n = demand.reduce((total, counts) => total + counts[c], 0); n > 0; n--) {
      const open = slots.filter(
        slot =>
          slot.seconds + seconds <= model.timeCapacitySeconds + LAYOUT_TOL &&
          slot.nights + nights <= model.nightsPerSlot &&
          slot.eventSeconds + eventSeconds <= model.eventWindowBudget + LAYOUT_TOL &&
          slot.overhangs + overhangs <= 1
      );
      if (open.length === 0) return demand;
      const lightest = open.reduce((best, slot) => (slot.seconds < best.seconds ? slot : best));
      lightest.counts[c]++;
      lightest.seconds += seconds;
      lightest.nights += nights;
      lightest.eventSeconds += eventSeconds;
      lightest.overhangs += overhangs;
    }
  }
  const lighter = Math.max(...slots.map(slot => slot.seconds)) < Math.max(...demand.map(loadOf)) - LAYOUT_TOL;
  return lighter ? slots.map(slot => slot.counts) : demand;
}

// A slot's launches one after another from t = 0. Nights, on a problem that states them without a sleep window, take no
// time.
function backToBack(counts: readonly number[], { layout }: PlanContext): ClassLaunch[] {
  const variantFirst = byVariant(layout);
  const order = counts.flatMap((n, c) => (n > 0 ? [c] : [])).sort((a, b) => variantFirst(a, b) || a - b);
  const launches: ClassLaunch[] = [];
  let launchAt = 0;
  for (const cls of order) {
    for (let i = 0; i < counts[cls]; i++) {
      launches.push({ cls, launchAt });
      launchAt += layout.classSeconds[cls];
    }
  }
  return launches;
}

// Flies the doubled launches that miss the 2x window at 1x (SPEC.md section 13). Launches of equal seconds and nights
// hold a slot identically, so the doubled ones among them first take the earliest times, and those still late are then
// demoted. No launch time moves, so the timeline stands. A demoted launch with no twin leaves it.
function settle(launches: readonly ClassLaunch[], ctx: PlanContext): ClassLaunch[] {
  const { layout, plan, window } = ctx;
  if (!(window > 0)) return launches.slice();
  const variantFirst = byVariant(layout);
  const alike = new Map<string, number[]>();
  launches.forEach(({ cls }, i) => {
    const start = layout.classAtStart[cls] ? '/start' : '';
    const key = `${layout.classSeconds[cls]}/${layout.classNights[cls]}${start}`;
    const positions = alike.get(key);
    if (positions) positions.push(i);
    else alike.set(key, [i]);
  });
  const out: (ClassLaunch | null)[] = launches.slice();
  for (const positions of alike.values()) {
    const classes = positions.map(i => launches[i].cls);
    const doubled = classes.filter(c => ctx.doubled[c]).sort((a, b) => variantFirst(a, b) || a - b);
    const late = positions.slice(0, doubled.length).filter(i => planAt(launches[i], ctx) > window + LAYOUT_TOL).length;
    const demoted: (number | null)[] = [];
    for (let n = 0; n < late; n++) {
      const { from, to } = plan.demote([...new Set(doubled)]);
      doubled.splice(doubled.indexOf(from), 1);
      demoted.push(to);
    }
    const reassigned = [...doubled, ...demoted, ...classes.filter(c => !ctx.doubled[c])];
    positions.forEach((i, n) => {
      const cls = reassigned[n];
      out[i] = cls === null ? null : { cls, launchAt: launches[i].launchAt };
    });
  }
  return out.filter(l => l !== null);
}

// Flies every launch inside the 2x window doubled, as the game does whatever the plan says (SPEC.md section 16). A 1x
// launch becomes its group's `copy`, the judge choosing the group; a doubled one with the wrong label becomes the same
// flight's other copy, at the same yield. Launch times do not move and a copy's block is no longer than its own, so the
// slot still verifies. A launch with no copy stays as it is.
function promote(launches: readonly ClassLaunch[], ctx: PlanContext): ClassLaunch[] {
  const { model, layout, plan } = ctx;
  const out = launches.slice();
  const relabel = (i: number, want: DoubledVariant): boolean => {
    const { cls, launchAt } = out[i];
    if (layout.classVariant[cls] === want) return true;
    const copyOf = (g: number) => model.groups[g].copy[want];
    const able = plan.groupsOf[cls].filter(
      g => plan.counts[g] > 0 && copyOf(g) >= 0 && (ctx.doubled[cls] || plan.doubledOnMenu[g][want])
    );
    if (able.length === 0) return false;
    const from = ctx.doubled[cls] ? able[0] : plan.leastMissed(able, copyOf);
    const to = copyOf(from);
    plan.flyAs(from, to);
    out[i] = { cls: layout.classOf[to], launchAt };
    return true;
  };
  labelInsideWindow(
    out.flatMap((l, i) => (goesUpInside(l, ctx) ? [i] : [])),
    i => ctx.overhang[out[i].cls],
    relabel
  );
  return out;
}

// When a launch's block ends. One at T+0 in the night holds its slot to its landing (SPEC.md section 17).
function blockEnd(l: ClassLaunch, ctx: DaysContext): number {
  const { classAtStart, classAtStartBlock } = ctx.layout;
  return l.launchAt + (classAtStart[l.cls] ? classAtStartBlock[l.cls] : blockOf(l.cls, ctx));
}

// Lays a slot out around its launch at T+0, if it has one: a plan that starts in the night may send one launch a slot
// then (SPEC.md section 17). The rest of the slot starts at the first waking instant after that launch lands, some
// whole days in and some seconds into the next, so it is laid out as a plan with fewer days and a wake offset. A second
// launch at T+0, which the start row rules out, is dropped, and so is one that outlasts the slot.
function layOutAroundStart(demand: readonly number[], ctx: DaysContext, attempt: SlotAttempt): LaidSlot | null {
  const { layout, day, plan } = ctx;
  const starts = demand.flatMap((n, c) => (n > 0 && layout.classAtStart[c] ? new Array<number>(n).fill(c) : []));
  if (starts.length === 0) return layOutSlot(demand, ctx, attempt);
  const rest = demand.map((n, c) => (layout.classAtStart[c] ? 0 : n));
  const [cls, ...extra] = starts;
  for (const c of extra) plan.drop([c]);
  const nights = layout.classNights[cls];
  const intoDay = layout.classSeconds[cls] - nights * day.wakingSeconds;
  if (nights > day.nights || (nights === day.nights && intoDay > day.tailSeconds + LAYOUT_TOL)) {
    plan.drop([cls]);
    return layOutSlot(rest, ctx, attempt);
  }
  const dayAfter: DaySchedule = {
    ...day,
    horizonSeconds: day.horizonSeconds - nights * DAY_SECONDS,
    nights: day.nights - nights,
    windows: Math.max(0, day.windows - nights),
    wakeOffsetSeconds: Math.max(0, intoDay),
  };
  const laid = layOutSlot(rest, { ...ctx, day: dayAfter }, attempt);
  if (laid === null) return null;
  return {
    ...laid,
    launches: [
      { cls, launchAt: -day.firstNightSeconds },
      ...laid.launches.map(l => ({ cls: l.cls, launchAt: l.launchAt + nights * DAY_SECONDS })),
    ],
  };
}

// Re-times a laid-out slot with its doubled launches in front: the `event` ones by block, shortest first, then the
// `overhang`, then the rest as they were. The segments can serve the doubled ones badly when a wake offset cuts the
// first one short (SPEC.md section 17). A launch at T+0 stays first, and what ends past the horizon is dropped from the
// end.
function regroup(laid: readonly ClassLaunch[], ctx: DaysContext): ClassLaunch[] {
  const { layout, doubled, overhang, day, plan } = ctx;
  const start = laid.filter(l => layout.classAtStart[l.cls]);
  const rest = laid.filter(l => !layout.classAtStart[l.cls]);
  const order = [
    ...rest
      .filter(l => doubled[l.cls] && !overhang[l.cls])
      .sort((a, b) => blockOf(a.cls, ctx) - blockOf(b.cls, ctx) || a.cls - b.cls),
    ...rest.filter(l => overhang[l.cls]),
    ...rest.filter(l => !doubled[l.cls]),
  ];
  const timeline = compact(order, ctx, start.length > 0 ? blockEnd(start[0], ctx) : undefined);
  while (timeline.length > 0 && blockEnd(timeline.at(-1)!, ctx) > day.horizonSeconds + LAYOUT_TOL) {
    plan.drop([timeline.pop()!.cls]);
  }
  return [...start, ...timeline];
}

// Lays slot `k` out as `attempt` says and settles it against the window. While the verifier rejects the result, one
// more launch is dropped and the slot is laid out again. An empty slot always verifies, so this ends. Null when
// `attempt` folds ships and the folded chain does not stand.
function layOutVerified(demand: readonly number[], k: number, ctx: DaysContext, attempt: SlotAttempt): LaidSlot | null {
  let counts = demand;
  for (;;) {
    const laid = layOutAroundStart(counts, ctx, attempt);
    if (laid === null) return null;
    const launches = promote(settle(attempt.regroup ? regroup(laid.launches, ctx) : laid.launches, ctx), ctx);
    if (faultOf(launches, ctx) === null) return { ...laid, launches };
    ctx.plan.stats.verifierRetries++;
    const flown = new Array<number>(ctx.layout.classes).fill(0);
    for (const l of launches) flown[l.cls]++;
    const classes = flown.flatMap((n, c) => (n > 0 ? [c] : []));
    if (classes.length === 0) throw new Error(`layout: slot ${k} fails verification with nothing left in it`);
    flown[ctx.plan.drop(classes)]--;
    counts = flown;
  }
}

// The orders tried on a slot that holds a doubled launch (SPEC.md section 14).
const ATTEMPTS: readonly SlotOrder[] = ['doubledFirst', 'strict', 'usual'];

// Slot `k` laid out for the plan. With a doubled launch in it no order is best for every slot, so each is tried from
// the same plan, and again with the ships that took off early enough flown as folds. With a wake offset, or a start in
// the night, two are also tried regrouped (SPEC.md section 17). The judge keeps the best plan, ties to the earliest
// attempt.
function layOutBest(demand: readonly number[], k: number, ctx: DaysContext): ClassLaunch[] {
  const { day, plan } = ctx;
  const usesDoubled = demand.some((n, c) => n > 0 && ctx.doubled[c]);
  if (!usesDoubled) return layOutVerified(demand, k, ctx, { order: ATTEMPTS[0] })!.launches;
  const before = plan.save();
  const tried: { value: number; saved: SavedPlan; launches: ClassLaunch[] }[] = [];
  const attempt = (how: SlotAttempt): LaidSlot | null => {
    const limits = tried.length === 0 ? LAYOUT_LIMITS : ALTERNATIVE_LAYOUT_LIMITS;
    plan.restore(before);
    const laid = layOutVerified(demand, k, { ...ctx, limits }, how);
    if (laid !== null) tried.push({ value: plan.value(), saved: plan.save(), launches: laid.launches });
    return laid;
  };
  for (const order of ATTEMPTS) {
    const fold = foldable(attempt({ order })!, day);
    if (fold.size > 0) attempt({ order, fold });
  }
  if (day.wakeOffsetSeconds > 0 || day.firstNightSeconds > 0) {
    attempt({ order: 'doubledFirst', regroup: true });
    attempt({ order: 'usual', regroup: true });
  }
  const best = bestOf(tried);
  plan.restore(best.saved);
  return best.launches;
}

// Evens out slots that were laid out one at a time from a split the MILP only sorted (SPEC.md section 12). The busiest
// slot's last launch moves to the end of the slot it would finish soonest in, as long as the pair then finishes
// strictly sooner, by the horizon, and a doubled launch still goes up inside the window. This repeats until no move
// helps. Every launch keeps its class. The two slots are promoted again, since a move can put a launch inside the
// window or make it the slot's last there.
function shortenBusiest(slots: ClassLaunch[][], ctx: DaysContext): void {
  const { layout, day } = ctx;
  const freeFrom = (launches: readonly ClassLaunch[]) =>
    launches.length > 0 ? wakingFrom(blockEnd(launches.at(-1)!, ctx), day) : day.wakeOffsetSeconds;
  const maxMoves = slots.reduce((total, launches) => total + launches.length, 0) * slots.length;
  for (let moves = 0; moves < maxMoves; moves++) {
    const free = slots.map(freeFrom);
    const from = free.indexOf(Math.max(...free));
    const moving = slots[from].at(-1);
    // A launch at T+0 goes up then or not at all.
    if (moving === undefined || layout.classAtStart[moving.cls]) return;
    const freeWithout = freeFrom(slots[from].slice(0, -1));
    let to = -1;
    let soonest = Infinity;
    for (let k = 0; k < slots.length; k++) {
      if (k === from) continue;
      const moved = { cls: moving.cls, launchAt: free[k] };
      if (blockEnd(moved, ctx) > day.horizonSeconds + LAYOUT_TOL) continue;
      if (ctx.doubled[moved.cls] && !goesUpInside(moved, ctx)) continue;
      const end = wakingFrom(blockEnd(moved, ctx), day);
      if (Math.max(end, freeWithout) < free[from] - LAYOUT_TOL && end < soonest) [to, soonest] = [k, end];
    }
    if (to < 0) return;
    slots[from] = promote(slots[from].slice(0, -1), ctx);
    slots[to] = promote([...slots[to], { cls: moving.cls, launchAt: free[to] }], ctx);
    for (const k of [from, to]) assertVerifies(slots[k], `slot ${k} fails verification after balancing`, ctx);
  }
}

// The slots of a calendar that verified without the 2x window, flown under it (SPEC.md section 16).
function flyGiven(given: readonly (readonly CalendarLaunch[])[], ctx: PlanContext): ClassLaunch[][] {
  const classOfOption = new Map<number, number>();
  ctx.model.groups.forEach((grp, g) => grp.members.forEach(option => classOfOption.set(option, ctx.layout.classOf[g])));
  return given.map((launches, k) => {
    const slot = promote(
      launches.map(l => {
        const cls = classOfOption.get(l.option);
        if (cls === undefined) throw new Error(`layout: the given calendar flies option ${l.option}, in no group`);
        return { cls, launchAt: l.launchAt + ctx.shift };
      }),
      ctx
    );
    assertVerifies(slot, `given slot ${k} fails verification`, ctx);
    return slot;
  });
}

// The slots with the group each launch is flown as. A class's launches go to its groups in group order.
//
// A 1x launch still inside the 2x window is one `promote` found no copy for. The verifier rejects it when the menu
// holds one, so it has to fly as a group of its class that has no copy on the menu for its place in the slot (SPEC.md
// section 16). When none is to spare the launch leaves the plan, the judge choosing which of its class's groups gives
// it up. That can change which launch is the slot's last inside the window, so the assignment then starts over.
function assignGroups(slots: ClassLaunch[][], ctx: PlanContext): GroupLaunch[][] {
  const { plan } = ctx;
  for (;;) {
    const left = plan.counts.slice();
    const pinned = new Map<ClassLaunch, number>();
    const stuck = ctx.window > 0 ? pinInsideWindow(slots, left, pinned, ctx) : null;
    if (stuck !== null) {
      const { launches, i } = stuck;
      const { cls } = launches[i];
      const g = plan.leastMissed(plan.groupsOf[cls].filter(h => left[h] > 0));
      if (g < 0) throw new Error(`layout: class ${cls} has more launches than its groups`);
      plan.dropGroup(g);
      launches.splice(i, 1);
      continue;
    }
    const flown = slots.map(launches =>
      launches.map(l => {
        let g = pinned.get(l);
        if (g === undefined) {
          g = plan.groupsOf[l.cls].find(h => left[h] > 0);
          if (g === undefined) throw new Error(`layout: class ${l.cls} has more launches than its groups`);
          left[g]--;
        }
        return { g, at: planAt(l, ctx) };
      })
    );
    if (left.some(n => n !== 0)) throw new Error('layout: some group launches have no place on the calendar');
    return flown;
  }
}

// Gives each 1x launch inside the window a group in `pinned`, taken from the launches `left` per group. Returns the
// first one there is no such group for, or null.
function pinInsideWindow(
  slots: ClassLaunch[][],
  left: number[],
  pinned: Map<ClassLaunch, number>,
  ctx: PlanContext
): { launches: ClassLaunch[]; i: number } | null {
  const { plan, window } = ctx;
  for (const launches of slots) {
    const lastInside = launches.findLastIndex(l => planAt(l, ctx) <= window + VERIFY_TOL_SECONDS);
    for (let i = 0; i < launches.length; i++) {
      const l = launches[i];
      if (ctx.doubled[l.cls] || !(planAt(l, ctx) < window - VERIFY_TOL_SECONDS)) continue;
      const variant = i === lastInside ? 'overhang' : 'event';
      const g = plan.groupsOf[l.cls].find(h => left[h] > 0 && !plan.doubledOnMenu[h][variant]);
      if (g === undefined) return { launches, i };
      left[g]--;
      pinned.set(l, g);
    }
  }
  return null;
}

export interface PlanLayout {
  // The plan as laid out, per group: the solve's counts less what was trimmed, demotions and promotions moved.
  counts: number[];
  calendar: CalendarLaunch[][];
  stats: LayoutStats;
}

// What `layOutPlan` lays out. The split over the slots comes from the MILP's class columns or from a calendar.
export type LayoutRequest = {
  model: Model;
  layout: Layout;
  counts: readonly number[];
  options: readonly LaunchOption[];
  solve: MilpSolve;
  judge: Judge;
  verify?: typeof slotFault;
} & ({ columnValues: Float64Array; given?: undefined } | { given: readonly (readonly CalendarLaunch[])[] });

// Lays out the plan of `counts` launches per group, split over the slots as the class columns in `columnValues` have it,
// or as the calendar `given` has it. `judge` scores group counts, higher being better, and picks what is trimmed or
// demoted. Without a sleep window nothing should need trimming before the pad stage, so a slot the verifier rejects
// throws.
export function layOutPlan(request: LayoutRequest): PlanLayout {
  const { model, layout, counts, options, solve, judge, verify = slotFault } = request;
  const { day } = model;
  const onPad = model.fuelingRate > 0;
  // With the pad and a sleep window, the slots are laid out against a window that closes a little early, as the MILP's
  // rows read it. Once the pad spaces them, launches sent at the close cannot all go up there (SPEC.md section 18).
  const window = model.eventWindowSeconds - model.eventWindowPadReserve;
  const stats: LayoutStats = {
    launchesTrimmed: 0,
    overnightTrimmed: 0,
    layoutSolves: 0,
    marginResolves: 0,
    verifierRetries: 0,
    ...((day !== null || onPad) && window > 0 && { launchesDemoted: 0, launchesPromoted: 0 }),
  };
  const plan = new DraftPlan(model, layout, counts, options, judge, stats);
  const ctx: PlanContext = {
    model,
    layout,
    plan,
    doubled: layout.classVariant.map(variant => variant !== 'normal'),
    overhang: layout.classVariant.map(variant => variant === 'overhang'),
    window,
    // The regular day starts at the wake-up at or before the plan's start or, when that is in the night, at the one
    // after (SPEC.md section 17).
    shift: day === null ? 0 : day.wakeOffsetSeconds - day.firstNightSeconds,
    sleep: timelineOf(model),
    verify,
  };

  let slots: ClassLaunch[][];
  if (request.given) {
    slots = flyGiven(request.given, ctx);
  } else if (day === null) {
    slots = balance(slotDemand(request.columnValues, ctx), ctx).map((slotCounts, k) => {
      const launches = promote(backToBack(slotCounts, ctx), ctx);
      assertVerifies(launches, `slot ${k} laid back to back fails verification`, ctx);
      return launches;
    });
  } else {
    const daysCtx: DaysContext = {
      ...ctx,
      classSeconds: layout.classSeconds,
      classNights: layout.classNights,
      day,
      solve,
      limits: LAYOUT_LIMITS,
      weighDrops: onPad,
    };
    slots = slotDemand(request.columnValues, ctx).map((slotCounts, k) => layOutBest(slotCounts, k, daysCtx));
    shortenBusiest(slots, daysCtx);
  }

  let flown = assignGroups(slots, ctx);
  if (onPad) flown = retimeOnPad(flown, { model, options, plan, sleep: ctx.sleep, verify });
  // A group's launches are all flown as its first member, as the solver reports them.
  const calendar = flown.map(launches =>
    launches.map(({ g, at }): CalendarLaunch => {
      const { members, timeSeconds, nights, variant } = model.groups[g];
      return {
        option: members[0],
        optionId: options[members[0]].id,
        launchAt: at,
        wakingSeconds: timeSeconds,
        nights,
        doubled: variant !== 'normal',
      };
    })
  );
  return { counts: plan.counts, calendar, stats };
}
