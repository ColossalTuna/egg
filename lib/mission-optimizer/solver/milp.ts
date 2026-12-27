// The mixed-integer programs handed to HiGHS: the continuous scale LPs, one per target, and the integer
// outer-approximation MILP. See SPEC.md sections 2-4.

import {
  PAD_LEVEL_FLOOR,
  UNBOUNDED_PER_SLOT,
  blockSeconds,
  boundsFollowFromRows,
  eventLaunches,
  maxLaunches,
  type Group,
  type Model,
} from './model';
import { finiteQ, logHit } from '../objective';
import { INF, type MilpModel } from './types';
import type { CapacityVariant } from '../types';
import { FIT_INTEGER_TOL, WINDOW_TOL, fitCoefficient, fitQs, leastWakingIn } from './days';

// Do not use `objective.gPrime` here. Its cap would give every cut at a tiny score the same slope (SPEC.md section 4).
function slopeAt(s: number): number {
  return 1 / Math.expm1(s);
}

// Slot columns are per duration class, not per group. The rows that read them see only a launch's seconds, nights,
// capacity variant, whether it goes up at T+0, and its pad level, so groups that agree on all five share `slots`
// columns, and a `class_c` row ties their totals to them. See SPEC.md sections 2, 9, 11, 17 and 18.
interface DurationClasses {
  classes: number;
  classOf: number[]; // per group; the arrays below are per class
  classSeconds: number[];
  classNights: number[];
  classVariant: CapacityVariant[];
  classCap: number[]; // most launches per slot
  classCharge: number[]; // seconds `slot_k` charges a launch (`slotCharge`)
  // Whether the class goes up at T+0 in the night the plan starts in, and the most seconds any of its groups then holds
  // its slot; false and 0 for every other class.
  classAtStart: boolean[];
  classAtStartBlock: number[];
  classPadLevel: number[]; // seconds of fueling, rounded down (`padLevelOf`)
  classFirst: boolean[]; // whether it can be a slot's first launch
}

export interface Layout extends DurationClasses {
  slots: number;
  groups: number;
  crafts: number;
  targets: number;
  // The distinct pad levels, ascending; empty when fueling never matters. Each slot has one binary column (`padCol`)
  // for every level past the first.
  padLevels: number[];
  // The first column of each block. The slot columns come first (`nCol`).
  groupTotalBase: number;
  craftBase: number;
  // One score per target: sigma, the score in units of theta, in the 'oa' model, and the raw score in a 'scale' LP.
  scoreBase: number;
  envelopeBase: number; // -1 in a 'scale' LP, which has no envelope
  padBase: number;
  columnCount: number;
}

type ProgramKind = 'scale' | 'oa';

function durationClasses(model: Model): DurationClasses {
  const classOf: number[] = [];
  const classSeconds: number[] = [];
  const classNights: number[] = [];
  const classVariant: CapacityVariant[] = [];
  const classCap: number[] = [];
  const classCharge: number[] = [];
  const classAtStart: boolean[] = [];
  const classAtStartBlock: number[] = [];
  const classPadLevel: number[] = [];
  const classFirst: boolean[] = [];

  const padLevel = padLevelOf(model);
  const shared = new Map<string, number>();
  model.groups.forEach((grp, g) => {
    const level = padLevel(grp.padSeconds);
    // A group whose bound is a stand-in keeps a class of its own, because its `cap` holds only for itself.
    const sharable = boundsFollowFromRows(grp, model);
    const key = [grp.timeSeconds, grp.nights, grp.variant, grp.atStart, level].join('/');
    let c = sharable ? shared.get(key) : undefined;
    if (c === undefined) {
      c = classSeconds.length;
      if (sharable) shared.set(key, c);
      const perSlot = launchesPerSlot(model, grp);
      classSeconds.push(grp.timeSeconds);
      classNights.push(grp.nights);
      classVariant.push(grp.variant);
      classCap.push(sharable ? perSlot : Math.min(perSlot, grp.cap));
      classCharge.push(slotCharge(model, grp));
      classAtStart.push(grp.atStart);
      classAtStartBlock.push(0);
      classPadLevel.push(level);
      classFirst.push(false);
    }
    classOf[g] = c;
    classAtStartBlock[c] = Math.max(classAtStartBlock[c], grp.atStartBlock);
    classFirst[c] ||= canGoFirst(model, grp);
  });
  return {
    classes: classSeconds.length,
    classOf,
    classSeconds,
    classNights,
    classVariant,
    classCap,
    classCharge,
    classAtStart,
    classAtStartBlock,
    classPadLevel,
    classFirst,
  };
}

// The most launches of `grp` one slot's rows allow, in the units each row is written in so that the bound never
// contradicts its row.
function launchesPerSlot(model: Model, grp: Group): number {
  let most = UNBOUNDED_PER_SLOT;
  if (grp.timeSeconds > 0) most = Math.min(most, maxLaunches(model.timeCapacitySeconds, grp.timeSeconds));
  if (grp.nights > 0) most = Math.min(most, Math.floor(model.nightsPerSlot / grp.nights));
  if (grp.variant === 'overhang' || grp.atStart) return Math.min(most, 1);
  if (grp.variant === 'event') return Math.min(most, eventLaunches(grp.timeSeconds, grp.nights, model));
  return most;
}

// The seconds `slot_k` charges one launch: its waking seconds. A doubled launch has to go up inside the 2x window, and
// under a sleep window its block may then hold more waking seconds than that, wherever in the window it starts. It is
// charged the least it can hold, less `WINDOW_TOL` so that rounding never makes the charge exceed that least (SPEC.md
// section 14). A launch at T+0 has a known start, and its seconds are exact.
function slotCharge(model: Model, grp: Group): number {
  const day = model.day;
  if (day === null || grp.variant === 'normal' || grp.atStart) return grp.timeSeconds;
  const block = blockSeconds(grp.timeSeconds, grp.nights, day);
  const least = leastWakingIn(block, model.eventWindowLatest, day.wakingSeconds, day.wakeOffsetSeconds) - WINDOW_TOL;
  return Math.max(least, grp.timeSeconds);
}

// Whether a launch of `grp` can be a slot's first. With a 2x window the first launch goes up inside it and so flies
// doubled, unless the menu has no doubled copy of it (SPEC.md section 16).
function canGoFirst(model: Model, grp: Group): boolean {
  if (!(model.eventWindowSeconds > 0)) return true;
  return grp.variant !== 'normal' || grp.copy.event < 0 || grp.copy.overhang < 0;
}

// So that a fueling of exactly a power of 16 lands on its own level whatever `log2` rounds it to.
const PAD_LEVEL_TOL = 1e-12;

// The least a slot loses when its first launch takes this many seconds to fuel: that launch goes up no sooner than its
// own fueling after T+0 (SPEC.md section 18). Rounded down to a power of 16, which keeps the levels few and the loss a
// lower bound. It is never more than the slot holds, so an empty slot stays feasible, nor, with a sleep window, than
// what is left of the first waking window. A plan that starts in the night loses nothing: its first launches are fueled
// in that night.
function padLevelOf(model: Model): (padSeconds: number) => number {
  const day = model.day;
  let most = model.timeCapacitySeconds;
  if (day !== null) most = day.firstNightSeconds > 0 ? 0 : Math.min(most, day.wakingSeconds - day.wakeOffsetSeconds);
  return padSeconds => {
    if (padSeconds < PAD_LEVEL_FLOOR) return 0;
    return Math.min(most, 16 ** Math.floor(Math.log2(padSeconds) / 4 + PAD_LEVEL_TOL));
  };
}

function padLevelsOf(classPadLevel: readonly number[]): number[] {
  const levels = [...new Set(classPadLevel)].sort((a, b) => a - b);
  return levels[levels.length - 1] > 0 ? levels : [];
}

export function layoutOf(model: Model, kind: ProgramKind): Layout {
  const slots = model.slots;
  const groups = model.groups.length;
  const crafts = model.craftables.length;
  const targets = model.sortedTargets.length;
  const classes = durationClasses(model);
  const padLevels = padLevelsOf(classes.classPadLevel);
  const groupTotalBase = classes.classes * slots;
  const craftBase = groupTotalBase + groups;
  const scoreBase = craftBase + crafts;
  const scoreEnd = scoreBase + targets;
  const padBase = kind === 'oa' ? scoreEnd + targets : scoreEnd;
  return {
    ...classes,
    slots,
    groups,
    crafts,
    targets,
    padLevels,
    groupTotalBase,
    craftBase,
    scoreBase,
    envelopeBase: kind === 'oa' ? scoreEnd : -1,
    padBase,
    columnCount: padBase + slots * Math.max(0, padLevels.length - 1),
  };
}

function padCol(layout: Layout, slot: number, level: number): number {
  return layout.padBase + slot * (layout.padLevels.length - 1) + level - 1;
}

export function nCol(layout: Layout, durationClass: number, slot: number): number {
  return durationClass * layout.slots + slot;
}

export function effectiveQs(model: Model): number[] {
  return model.Qs.map(finiteQ);
}

// While reading a model, HiGHS discards an entry at or below the first and rejects the model for one at or above the
// second. No option can move either limit (SPEC.md section 3).
const SMALL_MATRIX_VALUE = 1e-9;
const LARGE_MATRIX_VALUE = 1e15;

// A row with an entry outside this range is scaled, to keep it a factor of 1000 clear of both limits where possible.
const SAFE_COEFFICIENT = 1e-6;
const SAFE_LARGE_COEFFICIENT = 1e12;

function scaleBound(bound: number, scale: number): number {
  if (bound >= INF) return INF;
  if (bound <= -INF) return -INF;
  const scaled = bound * scale;
  if (scaled >= INF) return INF;
  if (scaled <= -INF) return -INF;
  return scaled;
}

// A row whose own coefficients span more than HiGHS can read at any scale. `solve.ts` catches exactly this class and
// falls back to the plans that need no MILP.
export class RowRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RowRangeError';
  }
}

class Rows {
  private readonly names: string[] = [];
  private readonly offsets: number[] = [];
  private readonly indices: number[] = [];
  private readonly values: number[] = [];
  private readonly lower: number[] = [];
  private readonly upper: number[] = [];
  private current: Map<number, number> | null = null;
  private currentName = '';

  begin(name: string): void {
    this.current = new Map();
    this.currentName = name;
  }

  add(column: number, coefficient: number): void {
    if (coefficient === 0) return;
    const row = this.current!;
    row.set(column, (row.get(column) ?? 0) + coefficient);
  }

  end(lo: number, up: number): void {
    const row = this.current!;
    const name = this.currentName;
    this.current = null;

    const entries: [number, number][] = [];
    let smallest = Infinity;
    let largest = 0;
    for (const [column, coefficient] of row) {
      if (coefficient === 0) continue;
      entries.push([column, coefficient]);
      const magnitude = Math.abs(coefficient);
      if (magnitude < smallest) smallest = magnitude;
      if (magnitude > largest) largest = magnitude;
    }
    // An empty row reads `0 in [lo, up]`. Dropping it is sound because every row built here has 0 within its bounds.
    if (entries.length === 0) return;
    entries.sort((a, b) => a[0] - b[0]);

    // The bounds are scaled with the entries, so the constraint is unchanged.
    const headroom = largest > 0 ? SAFE_LARGE_COEFFICIENT / largest : Infinity;
    const scale =
      smallest < SAFE_COEFFICIENT
        ? Math.max(1, Math.min(1 / smallest, headroom))
        : largest > SAFE_LARGE_COEFFICIENT
          ? Math.min(1, Math.max(headroom, SAFE_COEFFICIENT / smallest))
          : 1;

    // Handed over anyway, the row would lose its smallest terms without an error: a budget row would stop budgeting.
    if (smallest * scale <= SMALL_MATRIX_VALUE || largest * scale >= LARGE_MATRIX_VALUE) {
      throw new RowRangeError(
        `row ${name} spans ${smallest * scale} to ${largest * scale} after scaling, outside ` +
          `HiGHS's ingestion window (${SMALL_MATRIX_VALUE}, ${LARGE_MATRIX_VALUE})`
      );
    }

    this.names.push(name);
    this.offsets.push(this.indices.length);
    for (const [column, coefficient] of entries) {
      this.indices.push(column);
      this.values.push(coefficient * scale);
    }
    this.lower.push(scaleBound(lo, scale));
    this.upper.push(scaleBound(up, scale));
  }

  freeze(): Pick<MilpModel, 'rowCount' | 'rowNames' | 'rowLower' | 'rowUpper' | 'offsets' | 'indices' | 'values'> {
    return {
      rowCount: this.offsets.length,
      rowNames: this.names.slice(),
      rowLower: Float64Array.from(this.lower),
      rowUpper: Float64Array.from(this.upper),
      offsets: Int32Array.from(this.offsets),
      indices: Int32Array.from(this.indices),
      values: Float64Array.from(this.values),
    };
  }
}

interface Core {
  layout: Layout;
  rows: Rows;
  columnLower: Float64Array;
  columnUpper: Float64Array;
  columnIsInteger: Uint8Array;
}

// Whether the total gem cap holds at every point the columns allow, each group total being at most its `cap`. Exact, so
// a cap that could bind by as little as an ulp keeps its row.
export function gemCapIsSlack(model: Model): boolean {
  let load = 0;
  for (const grp of model.groups) if (grp.gemFraction > 0) load += grp.gemFraction * grp.cap;
  return load <= 1;
}

// The share of the gem budget that groups left out of the `gem` row may draw between them: a thousandth of the judge's
// `BUDGET_TOL`, which the plan is then held to with every group counted.
const NEGLIGIBLE_GEM_LOAD = 1e-12;

// Each group's coefficient in the `gem` row. Ship prices run from 1e10 to 4e38 gems, a wider span than HiGHS can read
// in one row. So the cheapest groups are written as free, as long as all of them flown to their caps draw at most
// `NEGLIGIBLE_GEM_LOAD`. See SPEC.md section 19.
export function gemCoefficients(model: Model): number[] {
  const out = model.groups.map(grp => grp.gemFraction);
  const order = out.map((_, g) => g).sort((a, b) => out[a] * model.groups[a].cap - out[b] * model.groups[b].cap);
  let load = 0;
  for (const g of order) {
    load += out[g] * model.groups[g].cap;
    if (load > NEGLIGIBLE_GEM_LOAD) break;
    out[g] = 0;
  }
  return out;
}

function columnBounds(
  model: Model,
  layout: Layout,
  kind: ProgramKind
): Pick<Core, 'columnLower' | 'columnUpper' | 'columnIsInteger'> {
  const columnLower = new Float64Array(layout.columnCount);
  const columnUpper = new Float64Array(layout.columnCount).fill(INF);
  const columnIsInteger = new Uint8Array(layout.columnCount);
  const setCount = (column: number, upper: number) => {
    columnUpper[column] = upper;
    columnIsInteger[column] = kind === 'oa' ? 1 : 0;
  };

  for (let k = 0; k < layout.slots; k++) {
    for (let c = 0; c < layout.classes; c++) setCount(nCol(layout, c, k), layout.classCap[c]);
    for (let j = 1; j < layout.padLevels.length; j++) setCount(padCol(layout, k, j), 1);
  }
  // Integer as well as the slot columns: a class row fixes only the sum of its groups' totals, which could otherwise
  // split into fractions.
  for (let g = 0; g < layout.groups; g++) setCount(layout.groupTotalBase + g, model.groups[g].cap);
  for (let p = 0; p < layout.crafts; p++) columnUpper[layout.craftBase + p] = Math.min(model.craftCaps[p], INF);
  if (kind === 'oa') {
    for (let t = 0; t < layout.targets; t++) {
      columnLower[layout.envelopeBase + t] = -INF;
      columnUpper[layout.envelopeBase + t] = 0;
    }
  }
  return { columnLower, columnUpper, columnIsInteger };
}

// Adds `coefficientOf` each class to the current row, on slot `k`'s columns.
function addClasses(rows: Rows, layout: Layout, k: number, coefficientOf: (c: number) => number): void {
  for (let c = 0; c < layout.classes; c++) rows.add(nCol(layout, c, k), coefficientOf(c));
}

// The rows on the plan's totals. `class_c` ties them to the slot columns.
function addTotalRows(rows: Rows, model: Model, layout: Layout, qs: readonly number[], theta: readonly number[]): void {
  const addGroups = (coefficientOf: (grp: Group, g: number) => number) =>
    model.groups.forEach((grp, g) => rows.add(layout.groupTotalBase + g, coefficientOf(grp, g)));

  for (let c = 0; c < layout.classes; c++) {
    rows.begin(`class_c${c}`);
    addGroups((_, g) => (layout.classOf[g] === c ? 1 : 0));
    for (let k = 0; k < layout.slots; k++) rows.add(nCol(layout, c, k), -1);
    rows.end(0, 0);
  }

  for (let i = 0; i < model.items.length; i++) {
    rows.begin(`cons_i${i}`);
    for (let p = 0; p < layout.crafts; p++) rows.add(layout.craftBase + p, model.consRows[i][p]);
    addGroups(grp => -grp.yieldByItem[i]);
    rows.end(-INF, model.baseInventoryByItem[i]);
  }

  for (let t = 0; t < layout.targets; t++) {
    rows.begin(`score_t${t}`);
    rows.add(layout.scoreBase + t, theta[t]);
    const craft = model.targetCraftIdx[t];
    if (craft >= 0) rows.add(layout.craftBase + craft, -qs[t]);
    addGroups(grp => -grp.legendaryByTarget[t]);
    rows.end(0, 0);
  }

  for (let a = 0; a < model.fuelAxes.length; a++) {
    rows.begin(`fuel_a${a}`);
    addGroups(grp => grp.fuelFractions[a]);
    rows.end(-INF, 1);
  }

  // Left out when it cannot bind: a budget far above the menu's prices could otherwise throw `RowRangeError`.
  if (Number.isFinite(model.gemBudget) && !gemCapIsSlack(model)) {
    const coefficients = gemCoefficients(model);
    rows.begin('gem');
    addGroups((_, g) => coefficients[g]);
    rows.end(-INF, 1);
  }

  if (Number.isFinite(model.craftBudgetCapacity)) {
    rows.begin('price');
    for (let p = 0; p < layout.crafts; p++) rows.add(layout.craftBase + p, model.craftPrices[p]);
    rows.end(-INF, model.craftBudgetCapacity);
  }
}

// The seconds a slot loses at each pad level while its first launch is fueled (SPEC.md section 18). With a 2x window
// that is at most the window's waking seconds: a slot that flies no class that can go first has no launch before the
// close.
function padLossesOf(model: Model, layout: Layout): number[] {
  if (!(model.eventWindowSeconds > 0)) return layout.padLevels;
  return layout.padLevels.map(level => Math.min(level, model.eventWindowBudget));
}

// Ends a row of slot `k` whose capacity `up` also loses the first launch's fueling: the top level's loss, less every
// step down that the slot's `padCol` columns take. The `padlevel` rows say which steps it may take.
function endWithPadLoss(rows: Rows, layout: Layout, k: number, padLosses: readonly number[], up: number): void {
  for (let j = 1; j < padLosses.length; j++) rows.add(padCol(layout, k, j), -(padLosses[j] - padLosses[j - 1]));
  rows.end(-INF, up - (padLosses.length > 0 ? padLosses[padLosses.length - 1] : 0));
}

// The slot's time and nights. Time is in raw seconds, because HiGHS's integer feasibility tolerance is absolute on the
// row (SPEC.md section 3).
function addSlotRows(rows: Rows, model: Model, layout: Layout): void {
  const padLosses = padLossesOf(model, layout);
  for (let k = 0; k < layout.slots; k++) {
    rows.begin(`slot_k${k}`);
    addClasses(rows, layout, k, c => layout.classCharge[c]);
    endWithPadLoss(rows, layout, k, padLosses, model.timeCapacitySeconds);
  }
  // A slot steps down to a level only by flying a class at that level or below that can go first.
  for (let k = 0; k < layout.slots; k++) {
    for (let j = 1; j < layout.padLevels.length; j++) {
      rows.begin(`padlevel_k${k}_j${j}`);
      rows.add(padCol(layout, k, j), 1);
      addClasses(rows, layout, k, c =>
        layout.classFirst[c] && layout.classPadLevel[c] <= layout.padLevels[j - 1] ? -1 : 0
      );
      rows.end(-INF, 0);
    }
  }
  for (let k = 0; k < layout.slots; k++) {
    rows.begin(`night_k${k}`);
    addClasses(rows, layout, k, c => layout.classNights[c]);
    rows.end(-INF, model.nightsPerSlot);
  }
}

// The 2x window (SPEC.md sections 11, 13 and 14) and the launch at T+0 (section 17). Without a window no class is
// doubled, so its rows are empty and `Rows.end` drops them.
//
// `window_k` and `overhang_k` are exact without a sleep window. With one they are valid inequalities, which the layout
// makes true.
function addLaunchTimeRows(rows: Rows, model: Model, layout: Layout): void {
  if (model.eventWindowSeconds > 0) {
    // The window loses the first launch's fueling as the slot does. Each doubled launch is also charged its own
    // fueling. That part is a reservation, not a valid inequality: where every slot launches at one instant, all but
    // one of the launches wait on the pad, and a doubled launch that waits past the close loses its yield (SPEC.md
    // section 18).
    const padLosses = padLossesOf(model, layout);
    for (let k = 0; k < layout.slots; k++) {
      rows.begin(`window_k${k}`);
      addClasses(rows, layout, k, c => {
        const fueling = Math.min(layout.classPadLevel[c], model.eventWindowBudget);
        if (layout.classVariant[c] === 'event') return layout.classSeconds[c] + fueling;
        return layout.classVariant[c] === 'overhang' ? fueling : 0;
      });
      endWithPadLoss(rows, layout, k, padLosses, model.eventWindowBudget);
    }
  }
  for (let k = 0; k < layout.slots; k++) {
    rows.begin(`windownight_k${k}`);
    addClasses(rows, layout, k, c => (layout.classVariant[c] === 'event' ? layout.classNights[c] : 0));
    rows.end(-INF, model.eventWindowNights);
  }
  // A slot flies one launch at a time, so at most one goes up at T+0.
  for (let k = 0; k < layout.slots; k++) {
    rows.begin(`start_k${k}`);
    addClasses(rows, layout, k, c => (layout.classAtStart[c] ? 1 : 0));
    rows.end(-INF, 1);
  }
  for (let k = 0; k < layout.slots; k++) {
    rows.begin(`overhang_k${k}`);
    addClasses(rows, layout, k, c => (layout.classVariant[c] === 'overhang' ? 1 : 0));
    rows.end(-INF, 1);
  }
  // Over all slots: every doubled launch goes up by the window's close, and the pad fuels them one at a time from T+0.
  rows.begin('pad_window');
  model.groups.forEach((grp, g) => {
    if (grp.variant !== 'normal') rows.add(layout.groupTotalBase + g, grp.padSeconds);
  });
  rows.end(-INF, model.eventWindowSeconds);
}

// How many launches of each length fit the separate waking windows of a slot, which the slot row pools. Valid
// inequalities: they cut off no plan that fits real days. SPEC.md sections 10 and 14.
function addFitRows(rows: Rows, model: Model, layout: Layout): void {
  const day = model.day;
  if (day === null) return;
  const { wakingSeconds } = day;
  const fitOf = (c: number, q: number) =>
    fitCoefficient(layout.classSeconds[c], layout.classNights[c], wakingSeconds, q);
  // A plan that starts after wake-up finds the start of the first window taken, which counts as one more daytime launch
  // there (SPEC.md section 17).
  const takenBeforeStart = (q: number) => fitCoefficient(day.wakeOffsetSeconds, 0, wakingSeconds, q);

  const fitQ = fitQs(layout.classSeconds, layout.classNights, wakingSeconds);
  for (let k = 0; k < layout.slots; k++) {
    for (const q of fitQ) {
      rows.begin(`fit_k${k}_q${q}`);
      addClasses(rows, layout, k, c => fitOf(c, q));
      rows.end(-INF, day.windows - takenBeforeStart(q));
    }
  }

  // The same for the `event` launches, against the waking windows before the 2x window's last waking instant: the whole
  // ones, and the part of the one that instant falls in.
  const isEvent = (c: number) => layout.classVariant[c] === 'event';
  const eventQ = fitQs(
    layout.classSeconds.map((sec, c) => (isEvent(c) ? sec : 0)),
    layout.classNights,
    wakingSeconds
  );
  for (let k = 0; k < layout.slots; k++) {
    for (const q of eventQ) {
      rows.begin(`windowfit_k${k}_q${q}`);
      addClasses(rows, layout, k, c => (isEvent(c) ? fitOf(c, q) : 0));
      const partial = Math.floor(((q + 1) * model.eventWindowPartial) / wakingSeconds + FIT_INTEGER_TOL) / q;
      rows.end(-INF, model.eventWindowNights + Math.min(1, partial) - takenBeforeStart(q));
    }
  }
}

// Slots in order of falling load. Every other row leaves them interchangeable, so without this each plan would appear
// `slots!` times in the search.
function addOrderRows(rows: Rows, layout: Layout): void {
  for (let k = 0; k + 1 < layout.slots; k++) {
    rows.begin(`order_k${k}`);
    addClasses(rows, layout, k, c => layout.classSeconds[c]);
    addClasses(rows, layout, k + 1, c => -layout.classSeconds[c]);
    rows.end(0, INF);
  }
}

// The order of the rows is part of the model: a node-limited search steers by it.
function buildCore(model: Model, qs: readonly number[], theta: readonly number[], kind: ProgramKind): Core {
  const layout = layoutOf(model, kind);
  const rows = new Rows();
  addTotalRows(rows, model, layout, qs, theta);
  addSlotRows(rows, model, layout);
  addLaunchTimeRows(rows, model, layout);
  addFitRows(rows, model, layout);
  addOrderRows(rows, layout);
  return { layout, rows, ...columnBounds(model, layout, kind) };
}

// The locals keep the returned closure from retaining `core.rows`.
function finisher(core: Core): (objective: Float64Array) => MilpModel {
  const frozen = core.rows.freeze();
  const { columnLower, columnUpper, columnIsInteger } = core;
  const columnCount = core.layout.columnCount;
  return objective => ({
    columnCount,
    columnLower,
    columnUpper,
    columnIsInteger,
    objective,
    ...frozen,
  });
}

// A cut's slope below this, in nats over every sigma the MILP can reach, is written as 0. It is the judge's own
// resolution (`EXACT_PRECISION.gapTol`).
const FLAT_CUT_SLOPE = 1e-12;

// A target whose ceiling is so high that the grid's floor lies past a score of `FLAT_FLOOR_SCORE` has only cuts where
// `log(1 - e^-s)` is nearly flat, so the envelope prices abandoning the target at almost nothing. The cut at that score
// prices it at 0.09 nats. The grid is then continued down to `DEEPEST_CUT_SCORE`, where abandoning the target costs
// about 5.6 nats. SPEC.md section 15.
export const FLAT_FLOOR_SCORE = 4;
export const DEEPEST_CUT_SCORE = 1e-2;

// `sigmaGrid`, continued below its floor at its own spacing when the floor lies past `FLAT_FLOOR_SCORE`.
export function extendedGrid(sigmaGrid: readonly number[], theta: number): readonly number[] {
  const sorted = [...sigmaGrid].filter(x => x > 0).sort((a, b) => a - b);
  if (sorted.length < 2 || !(theta * sorted[0] > FLAT_FLOOR_SCORE)) return sigmaGrid;
  const step = sorted[0] / sorted[1];
  if (!(step > 0 && step < 1)) return sigmaGrid;
  const extra: number[] = [];
  let point = sorted[0];
  do {
    point *= step;
    extra.push(point);
  } while (theta * point > DEEPEST_CUT_SCORE);
  return [...sigmaGrid, ...extra];
}

// Not 1: raw scores are so small that every reduced cost would sit inside HiGHS's dual feasibility tolerance, and it
// would report the all-zero point as optimal. SPEC.md section 4.
const SCALE_LP_OBJECTIVE = 1e9;

export function scaleLps(model: Model, qs: readonly number[]): (t: number) => MilpModel {
  const ones = new Array<number>(model.sortedTargets.length).fill(1);
  const core = buildCore(model, qs, ones, 'scale');
  const build = finisher(core);
  // Locals, as in `finisher`: the returned closure outlives the solve loop.
  const { columnCount, scoreBase } = core.layout;
  return t => {
    const objective = new Float64Array(columnCount);
    objective[scoreBase + t] = SCALE_LP_OBJECTIVE;
    return build(objective);
  };
}

// `extraSigmas[t]` adds tangents for target t at those points, in the units of `sigmaGrid`: `solve.ts` refines the
// envelope with them. Points outside (0, Infinity) are skipped.
export function buildOaMilp(
  model: Model,
  qs: readonly number[],
  theta: readonly number[],
  sigmaGrid: readonly number[],
  extraSigmas: readonly (readonly number[])[] = []
): MilpModel {
  const core = buildCore(model, qs, theta, 'oa');
  const { layout, rows } = core;

  for (let t = 0; t < layout.targets; t++) {
    const grid = [...extendedGrid(sigmaGrid, theta[t]), ...(extraSigmas[t] ?? [])];
    for (let j = 0; j < grid.length; j++) {
      const sigma = grid[j];
      const s = theta[t] * sigma;
      if (!(s > 0) || !Number.isFinite(s)) continue;
      const slope = theta[t] * slopeAt(s);
      const rhs = logHit(s) - slope * sigma;
      if (!Number.isFinite(slope) || !Number.isFinite(rhs)) continue;
      rows.begin(`cut_t${t}_${j}`);
      rows.add(layout.envelopeBase + t, 1);
      // Past s ~ 400 the slope is too small to share a row with the 1 above, and `Rows.end` would throw. Since sigma is
      // at most 1, leaving the term out moves the cut by at most `slope` nats. SPEC.md section 3.
      if (slope >= FLAT_CUT_SLOPE) rows.add(layout.scoreBase + t, -slope);
      rows.end(-INF, rhs);
    }
  }

  const objective = new Float64Array(layout.columnCount);
  for (let t = 0; t < layout.targets; t++) objective[layout.envelopeBase + t] = 1;
  return finisher(core)(objective);
}

export function decodeCounts(model: Model, layout: Layout, columnValues: Float64Array): number[] {
  return model.groups.map((grp, g) => {
    const v = columnValues[layout.groupTotalBase + g];
    return Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), grp.cap) : 0;
  });
}
