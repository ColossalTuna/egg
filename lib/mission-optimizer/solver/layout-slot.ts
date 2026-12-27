// Lays one slot's launches out on the player's days (SPEC.md section 10). The slot's overnight ships, with a null
// connector for every night nothing flies through, cut it into segments of waking time. The daytime launches are packed
// into those segments, greedily at first, and by a small MILP when the greedy leaves some over. A launch that fits
// nowhere leaves the plan, the judge choosing which.
//
// Indices: `c` is a duration class, `d` a position in `Packing.daytime`, and `j` a segment and the connector ending it.

import type { DaySchedule } from './days';
import type { DraftPlan } from './layout-draft';
import { DAY_SECONDS, INF, type MilpLimits, type MilpModel, type MilpSolve } from './types';

// Node limits, never timeouts: the layout decides what is trimmed, so a clock would make the plan depend on machine
// load (SPEC.md section 7).
export const LAYOUT_LIMITS: MilpLimits = { maxNodes: 1000, relGap: 1e-6 };

// The limits for every attempt after a slot's first. A layout MILP that cannot place everything usually runs to its
// node limit, and 1000 nodes here made post-MILP time 30 to 50% longer for at most 0.0005 in mean log10(joint) (SPEC.md
// section 14).
export const ALTERNATIVE_LAYOUT_LIMITS: MilpLimits = { maxNodes: 200, relGap: 1e-6 };

// The layout MILP works in hours, so a day row's coefficients are near the 1 its heads have.
const HOUR = 3600;

// Slack on the layout's own comparisons, in seconds: a tenth of the verifier's `VERIFY_TOL_SECONDS`, so nothing the
// layout accepts reaches the verifier's edge.
export const LAYOUT_TOL = 1e-7;

// HiGHS accepts an integer column within 1e-6 of a whole number, so a rounded layout can over-fill a day by hundredths
// of a second. When one does, the MILP is solved again with this taken off every day row. Taking it off the first time
// would forbid exact fits, such as sixteen one-hour launches in a sixteen-hour day.
const MARGIN_SECONDS = 1;

export interface SlotContext {
  // Per duration class: waking seconds, nights, whether it flies doubled, and whether it is an `overhang`.
  classSeconds: readonly number[];
  classNights: readonly number[];
  doubled: readonly boolean[];
  overhang: readonly boolean[];
  day: DaySchedule;
  solve: MilpSolve;
  limits: MilpLimits;
  // The plan the slot belongs to, which loses the launches the slot has no room for.
  plan: DraftPlan;
  // Whether `standOvernight` weighs its one-drop fix against dropping cheaper ships. Set with the fueling pad (SPEC.md
  // section 18).
  weighDrops: boolean;
}

export interface ClassLaunch {
  cls: number;
  // Seconds on the player's regular day, from the wake-up at or before the plan's start (SPEC.md section 17).
  launchAt: number;
}

// How a slot orders its launches (SPEC.md sections 13 and 14). Without a doubled launch the three are the same.
// - `doubledFirst`: doubled launches first, so they start inside the 2x window. A 1x daytime launch goes before the
//   last doubled ship only when nothing after it has room.
// - `strict`: the same, but a 1x daytime launch never goes before the last doubled ship.
// - `usual`: section 10's order.
export type SlotOrder = 'doubledFirst' | 'strict' | 'usual';

// One way to lay a slot out.
export interface SlotAttempt {
  order: SlotOrder;
  // Positions, among the connectors this order gives, of the doubled ships to fly as folds (`foldConnectors`).
  fold?: ReadonlySet<number>;
  // Whether the laid-out slot is re-timed with its doubled launches in front (SPEC.md section 17).
  regroup?: boolean;
}

// The seconds a launch of class `cls` holds its slot, as the verifier times it.
export function blockOf(cls: number, ctx: SlotContext): number {
  return ctx.classSeconds[cls] + ctx.classNights[cls] * ctx.day.sleepSeconds;
}

// `t` when the player is awake then, and otherwise the wake-up that ends the night `t` falls in.
export function wakingFrom(t: number, day: DaySchedule): number {
  const d = Math.floor((t + LAYOUT_TOL) / DAY_SECONDS);
  return t - d * DAY_SECONDS <= day.wakingSeconds + LAYOUT_TOL ? t : (d + 1) * DAY_SECONDS;
}

// `launches` in the order given, each at the first waking instant once the block before it has ended, starting at
// `from`. No launch of a timeline that verified goes up later than it did, so the result verifies (SPEC.md section 14).
export function compact(
  launches: readonly ClassLaunch[],
  ctx: SlotContext,
  from = ctx.day.wakeOffsetSeconds
): ClassLaunch[] {
  let free = from;
  return launches.map(({ cls }) => {
    const launchAt = wakingFrom(free, ctx.day);
    free = launchAt + blockOf(cls, ctx);
    return { cls, launchAt };
  });
}

// The class of a connector nothing flies through.
const NULL_CONNECTOR = -1;

// One or more nights of a slot, and the overnight launch of class `cls` that flies through them, if any. `flex` is that
// launch's waking seconds outside the whole waking windows it flies through. It is split between the `head`, before bed
// on the day it leaves, and the landing, after wake-up on the day it lands.
export interface Connector {
  cls: number;
  nights: number;
  flex: number;
  // A doubled ship, which takes off as early as its day allows. When that is more than its flex before bedtime, its
  // block ends before the wake-up its nights count to, and the next segment starts at that wake-up (SPEC.md section
  // 13).
  early: boolean;
}

// Where an alternating order starts. `largest` suits a first segment with no landing in it. A wake offset takes up the
// start of that segment as a landing would, so two more starts are tried there: `small` alternates from the smallest
// flex, and `smallest` flies the smallest first and then alternates from the largest (SPEC.md section 17).
type OrderStart = 'largest' | 'small' | 'smallest';

// Alternates large and small flexes, so a long landing is followed by a short take-off. `smallestLast` keeps the
// smallest for the end, so nothing long lands in the slot's trailing partial day.
function alternating(conns: readonly Connector[], smallestLast: boolean, start: OrderStart): Connector[] {
  const byFlex = conns.slice().sort((a, b) => a.flex - b.flex || a.cls - b.cls);
  const first = start === 'smallest' ? byFlex.splice(0, 1) : [];
  const last = smallestLast ? byFlex.splice(0, 1) : [];
  const middle: Connector[] = [];
  for (let large = start !== 'small'; byFlex.length > 0; large = !large) {
    middle.push(large ? byFlex.pop()! : byFlex.shift()!);
  }
  return [...first, ...middle, ...last];
}

// The slot's overnight launches, and null connectors for the rest of its nights, in alternating order. With
// `doubledFirst`, the doubled ships take the first nights, the `event` ones before the `overhang`, each kind
// alternating on its own (SPEC.md section 13). The order is a heuristic: another may place more, so the layout can trim
// a launch that would have fit, but never keeps one that does not.
function connectorsOf(
  counts: readonly number[],
  ctx: SlotContext,
  doubledFirst: boolean,
  start: OrderStart
): Connector[] {
  const { day } = ctx;
  const all: Connector[] = [];
  let nights = 0;
  counts.forEach((n, c) => {
    const m = ctx.classNights[c];
    if (m <= 0) return;
    for (let i = 0; i < n; i++) {
      const flex = ctx.classSeconds[c] - (m - 1) * day.wakingSeconds;
      all.push({ cls: c, nights: m, flex, early: ctx.doubled[c] });
      nights += m;
    }
  });
  for (; nights < day.nights; nights++) all.push({ cls: NULL_CONNECTOR, nights: 1, flex: 0, early: false });

  const isOverhang = (conn: Connector) => conn.early && ctx.overhang[conn.cls];
  const runs = doubledFirst
    ? [
        all.filter(conn => conn.early && !isOverhang(conn)),
        all.filter(isOverhang),
        all.filter(conn => !conn.early),
      ].filter(run => run.length > 0)
    : [all];
  return runs.flatMap((run, r) => alternating(run, r === runs.length - 1, r === 0 ? start : 'largest'));
}

// The part of segment `j` that is over before the plan starts (SPEC.md section 17).
function busyIn(j: number, day: DaySchedule): number {
  return j === 0 ? day.wakeOffsetSeconds : 0;
}

// The waking seconds of segment `j`: one waking window up to the bedtime its connector leaves before, or, after the
// last connector, the slot's trailing partial day.
function capacityOf(j: number, conns: readonly Connector[], day: DaySchedule): number {
  return (j < conns.length ? day.wakingSeconds : day.tailSeconds) - busyIn(j, day);
}

// Each connector's head around `used[j]` daytime seconds in each segment, and the first segment that is over-full, or
// -1 when the chain stands. Every head is as large as its segment allows, which is exact: a larger head only shortens
// the landing the next segment has to hold.
function chainHeads(
  conns: readonly Connector[],
  used: readonly number[],
  day: DaySchedule
): { heads: number[]; fail: number } {
  const W = day.wakingSeconds;
  const heads: number[] = [];
  let landing = 0;
  for (let j = 0; j < conns.length; j++) {
    const conn = conns[j];
    const landingRoom = j === conns.length - 1 ? day.tailSeconds : W;
    const least = Math.max(0, conn.flex - landingRoom);
    const most = Math.min(conn.early ? W : conn.flex, W, W - landing - used[j] - busyIn(j, day));
    if (most < least - LAYOUT_TOL) return { heads, fail: j };
    const head = Math.max(most, least);
    heads.push(head);
    landing = Math.max(0, conn.flex - head);
  }
  if (landing + used[conns.length] + busyIn(conns.length, day) > day.tailSeconds + LAYOUT_TOL) {
    return { heads, fail: conns.length };
  }
  return { heads, fail: -1 };
}

// Whether the connectors stand with no daytime launch around them.
function chainStands(conns: readonly Connector[], day: DaySchedule): boolean {
  return chainHeads(conns, new Array<number>(conns.length + 1).fill(0), day).fail < 0;
}

// The first connector order for `counts` that stands, or null: the doubled ships first where `order` has them so, then
// the usual one, each from every start its first segment calls for.
function standingConnectors(counts: readonly number[], ctx: SlotContext, order: SlotOrder): Connector[] | null {
  const starts: readonly OrderStart[] = ctx.day.wakeOffsetSeconds > 0 ? ['largest', 'small', 'smallest'] : ['largest'];
  for (const doubledFirst of order === 'usual' ? [false] : [true, false]) {
    for (const start of starts) {
      const conns = connectorsOf(counts, ctx, doubledFirst, start);
      if (chainStands(conns, ctx.day)) return conns;
    }
  }
  return null;
}

// The connectors of a slot whose overnight ships stand on their own, one after another and with every night they need.
// Drops ships until they do, and takes each off `counts`. A ship whose drop stands the chain up by itself goes before
// any other.
function standOvernight(counts: number[], ctx: SlotContext, order: SlotOrder): Connector[] {
  const { day, plan } = ctx;
  const overnightIn = (of: readonly number[]) => of.flatMap((n, c) => (n > 0 && ctx.classNights[c] > 0 ? [c] : []));
  const nights = () => counts.reduce((total, n, c) => total + n * ctx.classNights[c], 0);
  const dropOne = (classes: readonly number[]) => {
    counts[plan.drop(classes)]--;
    plan.stats.overnightTrimmed++;
  };

  while (nights() > day.nights) dropOne(overnightIn(counts));
  for (;;) {
    const conns = standingConnectors(counts, ctx, order);
    if (conns !== null) return conns;
    const candidates = overnightIn(counts);
    if (candidates.length === 0) throw new Error('layout: a slot with no overnight launch has no room for its nights');
    const fixes = candidates.filter(
      dropped =>
        standingConnectors(
          counts.map((n, c) => (c === dropped ? n - 1 : n)),
          ctx,
          order
        ) !== null
    );
    // The one ship that stands the chain up can be the plan's most valuable, where dropping several cheaper ones would
    // cost less. With the fueling pad the judge weighs the two (SPEC.md section 18).
    if (ctx.weighDrops && fixes.length > 0 && fixes.length < candidates.length) {
      const steps = dropsUntilStanding(counts, ctx, order, overnightIn);
      if (steps !== null && plan.previewDrops(steps).value > plan.previewDrops([fixes]).value) {
        steps.forEach(dropOne);
        continue;
      }
    }
    dropOne(fixes.length > 0 ? fixes : candidates);
  }
}

// The candidate classes of each drop when the judge drops freely among the overnight ships until the chain stands,
// worked out without dropping any. Null when the chain still does not stand after eight drops per class.
function dropsUntilStanding(
  counts: readonly number[],
  ctx: SlotContext,
  order: SlotOrder,
  overnightIn: (counts: readonly number[]) => number[]
): number[][] | null {
  const left = counts.slice();
  const maxSteps = overnightIn(counts).length * 8;
  const steps: number[][] = [];
  while (standingConnectors(left, ctx, order) === null) {
    const candidates = overnightIn(left);
    if (steps.length >= maxSteps || candidates.length === 0) return null;
    steps.push(candidates);
    left[ctx.plan.previewDrops(steps).classes.at(-1)!]--;
  }
  return steps;
}

// A doubled ship that takes off before bedtime by more than its flex and a night lands a night before its class says,
// in a waking window. Flown as a fold, it is a connector over one night fewer whose flex is a day longer, which makes
// it take off that early. A null connector follows it, so the slot's nights still add up and the rest of the landing
// day becomes a segment. Its block ends exactly at that landing, so the timeline verifies (SPEC.md section 14).
function foldConnectors(conns: readonly Connector[], fold: ReadonlySet<number>): Connector[] {
  return conns.flatMap((conn, j) =>
    fold.has(j) && conn.early
      ? [
          { ...conn, nights: conn.nights - 1, flex: conn.flex + DAY_SECONDS },
          { cls: NULL_CONNECTOR, nights: 1, flex: 0, early: false },
        ]
      : [conn]
  );
}

// The positions of the doubled ships that took off early enough to fly as folds.
export function foldable({ conns, heads }: LaidSlot, day: DaySchedule): Set<number> {
  const out = new Set<number>();
  conns.forEach((conn, j) => {
    if (conn.early && heads[j] >= conn.flex + day.sleepSeconds + LAYOUT_TOL) out.add(j);
  });
  return out;
}

// The daytime launches to pack into the segments between a slot's connectors.
interface Packing {
  ctx: SlotContext;
  order: SlotOrder;
  conns: readonly Connector[];
  // The daytime classes, in the order the greedy takes them.
  daytime: readonly number[];
  // The slot's launches per class.
  counts: readonly number[];
}

// `placed[d][j]`: launches of class `daytime[d]` in segment `j`.
type Placement = number[][];

const sum = (values: readonly number[]) => values.reduce((total, n) => total + n, 0);

function segmentSeconds(placed: Placement, { ctx, conns, daytime }: Packing): number[] {
  const used = new Array<number>(conns.length + 1).fill(0);
  daytime.forEach((c, d) => placed[d].forEach((n, j) => (used[j] += n * ctx.classSeconds[c])));
  return used;
}

function placedSeconds(placed: Placement, { ctx, daytime }: Packing): number {
  let total = 0;
  daytime.forEach((c, d) => {
    for (const n of placed[d]) total += n * ctx.classSeconds[c];
  });
  return total;
}

function placementStands(placed: Placement, packing: Packing): boolean {
  return chainHeads(packing.conns, segmentSeconds(placed, packing), packing.ctx.day).fail < 0;
}

const placesAll = (placed: Placement, { daytime, counts }: Packing) =>
  daytime.every((c, d) => sum(placed[d]) === counts[c]);

// The segments a doubled and a 1x daytime class may use, in the order each tries them (`SlotOrder`). Keeping 1x
// launches behind the last doubled ship leaves that ship's take-off as early as it can be.
function segmentOrder({ conns, order }: Packing): { doubled: number[]; normal: number[] } {
  const all = Array.from({ length: conns.length + 1 }, (_, j) => j);
  const split = order === 'usual' ? 0 : conns.findLastIndex(conn => conn.early) + 1;
  const after = all.slice(split);
  return { doubled: all, normal: order === 'strict' ? after : [...after, ...all.slice(0, split)] };
}

// Puts as many launches of each class as the chain stands with into each segment in turn. When everything is placed the
// result is optimal and no MILP is needed.
function greedyFill(packing: Packing): Placement {
  const { ctx, conns, daytime, counts } = packing;
  const segments = conns.length + 1;
  const used = new Array<number>(segments).fill(0);
  const segmentsFor = segmentOrder(packing);
  return daytime.map(c => {
    const s = ctx.classSeconds[c];
    const row = new Array<number>(segments).fill(0);
    let remaining = counts[c];
    for (const j of ctx.doubled[c] ? segmentsFor.doubled : segmentsFor.normal) {
      if (remaining <= 0) break;
      const base = used[j];
      let lo = 0;
      let hi = Math.min(remaining, Math.max(0, Math.floor((capacityOf(j, conns, ctx.day) - base) / s + 1e-9)));
      // The chain only gets harder to stand as a segment fills, so bisect for the most it takes.
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        used[j] = base + mid * s;
        if (chainHeads(conns, used, ctx.day).fail < 0) lo = mid;
        else hi = mid - 1;
      }
      used[j] = base + lo * s;
      row[j] = lo;
      remaining -= lo;
    }
    return row;
  });
}

// The packing as a MILP that maximizes the waking hours placed. Columns: whole `x[d][j]`, launches of class
// `daytime[d]` in segment `j`, then `head[j]` in hours. Rows: one per segment, holding its daytime launches, its own
// head and the landing before it to its waking time less `margin` seconds, and one per class, holding it to its count.
// Under `strict` the doubled classes are fixed where the greedy put them, so the MILP cannot trade a doubled launch for
// a longer 1x one (SPEC.md section 14).
function layoutMilp(packing: Packing, greedy: Placement, margin: number): MilpModel {
  const { ctx, conns, daytime, counts, order } = packing;
  const { day } = ctx;
  const K = conns.length;
  const segments = K + 1;
  const headBase = daytime.length * segments;
  const columnCount = headBase + K;
  const columnLower = new Float64Array(columnCount);
  const columnUpper = new Float64Array(columnCount);
  const columnIsInteger = new Uint8Array(columnCount);
  const objective = new Float64Array(columnCount);
  const segmentsFor = segmentOrder(packing);
  daytime.forEach((c, d) => {
    const s = ctx.classSeconds[c];
    const allowed = new Set(ctx.doubled[c] ? segmentsFor.doubled : segmentsFor.normal);
    for (let j = 0; j < segments; j++) {
      const col = d * segments + j;
      columnUpper[col] = allowed.has(j) ? Math.min(counts[c], Math.floor(capacityOf(j, conns, day) / s + 1e-9)) : 0;
      if (order === 'strict' && ctx.doubled[c]) columnLower[col] = columnUpper[col] = greedy[d][j];
      columnIsInteger[col] = 1;
      objective[col] = s / HOUR;
    }
  });
  for (let j = 0; j < K; j++) {
    const landingRoom = j === K - 1 ? day.tailSeconds : day.wakingSeconds;
    columnLower[headBase + j] = Math.max(0, conns[j].flex - landingRoom) / HOUR;
    columnUpper[headBase + j] = Math.min(conns[j].flex, day.wakingSeconds) / HOUR;
  }

  const rowNames: string[] = [];
  const rowUpper: number[] = [];
  const offsets: number[] = [];
  const indices: number[] = [];
  const values: number[] = [];
  const row = (name: string, terms: [number, number][], upper: number) => {
    rowNames.push(name);
    rowUpper.push(upper);
    offsets.push(indices.length);
    for (const [col, v] of terms.sort((a, b) => a[0] - b[0])) {
      indices.push(col);
      values.push(v);
    }
  };
  for (let j = 0; j < segments; j++) {
    const terms: [number, number][] = daytime.map((c, d) => [d * segments + j, ctx.classSeconds[c] / HOUR]);
    if (j < K) terms.push([headBase + j, 1]);
    // The landing before the segment is its connector's flex less that connector's head.
    if (j > 0) terms.push([headBase + j - 1, -1]);
    const flexBefore = j > 0 ? conns[j - 1].flex : 0;
    row(`day_j${j}`, terms, (capacityOf(j, conns, day) - flexBefore - margin) / HOUR);
  }
  daytime.forEach((c, d) => {
    const terms = Array.from({ length: segments }, (_, j): [number, number] => [d * segments + j, 1]);
    row(`count_c${c}`, terms, counts[c]);
  });

  return {
    columnCount,
    columnLower,
    columnUpper,
    columnIsInteger,
    objective,
    rowCount: rowNames.length,
    rowNames,
    rowLower: new Float64Array(rowNames.length).fill(-INF),
    rowUpper: Float64Array.from(rowUpper),
    offsets: Int32Array.from(offsets),
    indices: Int32Array.from(indices),
    values: Float64Array.from(values),
  };
}

// The MILP's placement, rounded and held to its column bounds and the class counts. Null when HiGHS has no incumbent:
// the model is infeasible, or the node limit came first.
function solveLayout(packing: Packing, greedy: Placement, margin: number): Placement | null {
  const { ctx, conns, daytime, counts } = packing;
  const model = layoutMilp(packing, greedy, margin);
  ctx.plan.stats.layoutSolves++;
  const solution = ctx.solve(model, ctx.limits);
  if (solution.status !== 'optimal' && solution.status !== 'feasible') return null;
  const segments = conns.length + 1;
  return daytime.map((c, d) => {
    const row = Array.from({ length: segments }, (_, j) => {
      const col = d * segments + j;
      const v = solution.columnValues[col];
      return Number.isFinite(v) ? Math.max(0, Math.min(Math.round(v), model.columnUpper[col])) : 0;
    });
    // Rounding can push a class over its count. The excess comes off its last segments.
    let excess = sum(row) - counts[c];
    for (let j = segments - 1; j >= 0 && excess > 0; j--) {
      const cut = Math.min(row[j], excess);
      row[j] -= cut;
      excess -= cut;
    }
    return row;
  });
}

// Takes launches off a rounded placement until the chain stands: the shortest launch of the over-full segment, or of
// the nearest one before it that holds any.
function repairPlacement(rounded: Placement, packing: Packing): Placement {
  const { ctx, conns, daytime } = packing;
  const placed = rounded.map(row => row.slice());
  for (;;) {
    const { fail } = chainHeads(conns, segmentSeconds(placed, packing), ctx.day);
    if (fail < 0) return placed;
    let j = fail;
    while (j >= 0 && placed.every(row => row[j] <= 0)) j--;
    if (j < 0) throw new Error('layout: the overnight chain fails with no daytime launch left to take off');
    let shortest = -1;
    daytime.forEach((c, d) => {
      if (placed[d][j] <= 0) return;
      if (shortest < 0 || ctx.classSeconds[c] < ctx.classSeconds[daytime[shortest]]) shortest = d;
    });
    placed[shortest][j]--;
  }
}

// The MILP's placement as one that stands exactly, or null when it has none.
function milpPlacement(packing: Packing, greedy: Placement): Placement | null {
  const solved = solveLayout(packing, greedy, 0);
  if (solved === null || placementStands(solved, packing)) return solved;
  packing.ctx.plan.stats.marginResolves++;
  const withMargin = solveLayout(packing, greedy, MARGIN_SECONDS);
  return withMargin !== null && placementStands(withMargin, packing) ? withMargin : repairPlacement(solved, packing);
}

// Packs the slot's daytime launches between `conns`, placing as much waking time as it can. Zero-second launches take
// no room and are left out.
function packDaytime(
  conns: readonly Connector[],
  counts: readonly number[],
  ctx: SlotContext,
  order: SlotOrder
): { packing: Packing; placed: Placement } {
  const longestFirst = counts
    .flatMap((n, c) => (n > 0 && ctx.classNights[c] === 0 && ctx.classSeconds[c] > 0 ? [c] : []))
    .sort((a, b) => ctx.classSeconds[b] - ctx.classSeconds[a] || a - b);
  const doubledFirst = order !== 'usual' && longestFirst.some(c => ctx.doubled[c]);
  // Doubled classes first take the earliest segments, the `event` ones before the `overhang`.
  const daytime = doubledFirst
    ? [
        ...longestFirst.filter(c => ctx.doubled[c] && !ctx.overhang[c]),
        ...longestFirst.filter(c => ctx.overhang[c]),
        ...longestFirst.filter(c => !ctx.doubled[c]),
      ]
    : longestFirst;
  const packing: Packing = { ctx, order, conns, daytime, counts };

  let placed = greedyFill(packing);
  const keepIfFuller = (other: Placement) => {
    if (placedSeconds(other, packing) > placedSeconds(placed, packing)) placed = other;
  };
  if (doubledFirst && order !== 'strict' && !placesAll(placed, packing)) {
    const usual = greedyFill({ ...packing, order: 'usual', daytime: longestFirst });
    keepIfFuller(daytime.map(c => usual[longestFirst.indexOf(c)]));
  }
  if (!placesAll(placed, packing)) {
    const solved = milpPlacement(packing, placed);
    if (solved !== null) keepIfFuller(solved);
  }
  return { packing, placed };
}

// The launch times of a placement that stands, in launch order.
function timeSegments(placed: Placement, heads: readonly number[], packing: Packing): ClassLaunch[] {
  const { ctx, conns, daytime, counts } = packing;
  const { day } = ctx;
  const launches: ClassLaunch[] = [];
  // A zero-second daytime launch takes no time, so it goes up when the plan starts.
  counts.forEach((n, c) => {
    if (ctx.classNights[c] !== 0 || ctx.classSeconds[c] > 0) return;
    for (let i = 0; i < n; i++) launches.push({ cls: c, launchAt: day.wakeOffsetSeconds });
  });
  // The chain reads only a segment's total, so its launches may go in any order. Doubled ones go first, shortest first,
  // which starts as many of them as early as any order can.
  const withinSegment = [
    ...daytime.filter(c => ctx.doubled[c]).sort((a, b) => ctx.classSeconds[a] - ctx.classSeconds[b] || a - b),
    ...daytime.filter(c => !ctx.doubled[c]),
  ];
  let startDay = 0;
  let landing = 0;
  for (let j = 0; j <= conns.length; j++) {
    const dayStart = startDay * DAY_SECONDS;
    let offset = landing + busyIn(j, day);
    for (const c of withinSegment) {
      const n = placed[daytime.indexOf(c)][j];
      for (let i = 0; i < n; i++) {
        launches.push({ cls: c, launchAt: dayStart + offset });
        offset += ctx.classSeconds[c];
      }
    }
    if (j === conns.length) break;
    const { cls, flex, nights } = conns[j];
    if (cls !== NULL_CONNECTOR) launches.push({ cls, launchAt: dayStart + day.wakingSeconds - heads[j] });
    landing = Math.max(0, flex - heads[j]);
    startDay += nights;
  }
  return launches;
}

// Finds room for the daytime launches the segments left over, `left[d]` of class `daytime[d]`, and counts them down as
// it does. The segments waste time: they hold a ship to every night its class counts, and a daytime launch inside one
// waking window. So the slot is re-timed in the same order (`compact`), and leftovers go on the end, in `daytime`
// order, while they end by the horizon (SPEC.md section 14). With a wake offset they are first tried in front, where a
// launch can fly on into the night. A 1x launch is kept from there when it would push a doubled one back (section 17).
// Returns `launches` as they came when nothing more fits.
function placeLeftovers(launches: ClassLaunch[], left: number[], { ctx, daytime }: Packing): ClassLaunch[] {
  const { day } = ctx;
  const latest = day.horizonSeconds + LAYOUT_TOL;
  const endOf = (timeline: readonly ClassLaunch[]) =>
    timeline.reduce((end, l) => Math.max(end, l.launchAt + blockOf(l.cls, ctx)), day.wakeOffsetSeconds);
  let order = launches;
  let gained = 0;
  if (day.wakeOffsetSeconds > 0) {
    const holdsDoubled = launches.some(l => ctx.doubled[l.cls]);
    daytime.forEach((c, d) => {
      if (holdsDoubled && !ctx.doubled[c]) return;
      for (; left[d] > 0; left[d]--, gained++) {
        const trial = [{ cls: c, launchAt: 0 }, ...order];
        if (endOf(compact(trial, ctx)) > latest) break;
        order = trial;
      }
    });
  }
  const retimed = compact(order, ctx);
  let free = endOf(retimed);
  daytime.forEach((c, d) => {
    for (; left[d] > 0; left[d]--, gained++) {
      const launchAt = wakingFrom(free, day);
      if (launchAt + ctx.classSeconds[c] > latest) break;
      retimed.push({ cls: c, launchAt });
      free = launchAt + ctx.classSeconds[c];
    }
  });
  return gained > 0 ? retimed : launches;
}

export interface LaidSlot {
  // In launch order.
  launches: ClassLaunch[];
  // The connectors the slot was laid out around, and the head of each.
  conns: Connector[];
  heads: number[];
}

// Lays out the launches `demand` gives a slot, per class, the way `attempt` says, and drops from the plan what does not
// fit. Null only when `attempt` folds ships and the folded chain does not stand.
export function layOutSlot(demand: readonly number[], ctx: SlotContext, attempt: SlotAttempt): LaidSlot | null {
  const counts = demand.slice();
  let conns = standOvernight(counts, ctx, attempt.order);
  if (attempt.fold) {
    conns = foldConnectors(conns, attempt.fold);
    if (!chainStands(conns, ctx.day)) return null;
  }

  const { packing, placed } = packDaytime(conns, counts, ctx, attempt.order);
  const { heads, fail } = chainHeads(conns, segmentSeconds(placed, packing), ctx.day);
  if (fail >= 0) throw new Error(`layout: segment ${fail} over-full after placement`);

  let launches = timeSegments(placed, heads, packing);
  const left = packing.daytime.map((c, d) => counts[c] - sum(placed[d]));
  if (left.some(n => n > 0)) launches = placeLeftovers(launches, left, packing);
  packing.daytime.forEach((c, d) => {
    for (let i = 0; i < left[d]; i++) ctx.plan.drop([c]);
  });
  return { launches, conns, heads };
}
