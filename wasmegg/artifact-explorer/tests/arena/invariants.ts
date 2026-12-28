// The arena's invariant checks: properties a plan must have whatever the optimum is. ARENA.md, "What the arena checks",
// lists them. Probabilities are compared by the difference of their logs, in nats; the log of 0 is -Infinity.

import { ei, spaceshipList } from 'lib';
import { EFFORT_LAUNCH_PERIOD_SECONDS, EFFORT_LEVELS } from 'lib/mission-optimizer/effort';
import type { RecipeDAG } from 'lib/mission-optimizer/types';
import type { Capabilities, Planner } from './contract';
import {
  budgetsOf,
  craftUnitPrices,
  feasible,
  fuelWithinCapacity,
  oracleInstanceOf,
  run,
  signature,
  type SolveOverrides,
  type Solved,
} from './harness';
import type { ArenaInstance } from './instances';
import { calendarFaults } from './calendar';
import { evaluateAllocationJoint, evaluateAllocationJointFloat } from '../oracle/evaluate';
import { mulberry32 } from '../oracle/generate';

// Tolerances in nats. Exact: the same problem in another order. Rebuilt: rescaled inputs, or another evaluator's
// figure. Order: whether one plan beats another.
const EXACT_NATS = 1e-9;
const REBUILT_NATS = 1e-6;
const ORDER_NATS = 1e-6;

const SHUFFLE_SEEDS = 3;
const DETERMINISM_REPEATS = 3;

// How many options D2 tries adding.
const KOPT4_MAX_CANDIDATES = 32;
// How many launches of one option a D1 or D2 edit removes or adds at most.
const KOPT_MAX_DELTA = 2;

const lg = (p: number): number => (p > 0 ? Math.log(p) : -Infinity);

function dropped(from: number, to: number, tol = ORDER_NATS): boolean {
  return lg(to) < lg(from) - tol;
}

function improved(base: number, candidate: number, tol = ORDER_NATS): boolean {
  return lg(candidate) > lg(base) + tol;
}

function differs(a: number, b: number, tol: number): boolean {
  const la = lg(a);
  const lb = lg(b);
  if (la === -Infinity && lb === -Infinity) return false;
  return Math.abs(la - lb) > tol;
}

// Written into `results/*.json` and cited in ARENA.md, so ids are added and never renumbered. There is no B4.
export type InvariantId =
  | 'A1-fuel'
  | 'A2-time'
  | 'A3-menu'
  | 'A4-inventory'
  | 'A5-effort'
  | 'A6-zerog'
  | 'A7-crafting'
  | 'A8-targets'
  | 'A9-golden-eggs'
  | 'A10-sleep'
  | 'A11-window'
  | 'B1-option-order'
  | 'B2-target-order'
  | 'B3-fuel-scale'
  | 'B5-determinism'
  | 'B6-duplicate'
  | 'C0-contract'
  | 'C1-feasibility'
  | 'C1-inconclusive'
  | 'C2-honesty'
  | 'C3-joint-product'
  | 'M1-solo-product'
  | 'M2-projection'
  | 'M3-union'
  | LocalOptimalityId
  // The search ran out of evaluations without finding an improvement, which is no verdict.
  | `${LocalOptimalityId}-inconclusive`;

export type LocalOptimalityId = 'D1-2opt' | 'D2-4opt';

// A check that throws is reported under its function name with this suffix, and `invariants.spec.ts` fails on it.
export type ViolationId = InvariantId | `${string}-threw`;

export interface Violation {
  invariant: ViolationId;
  instance: string;
  detail: string;
  nats?: number;
}

// The probability below which `toFixed(6)` on a percentage prints zeros.
const PCT_FIXED_FLOOR = 1e-8;
const pct = (x: number) => (x < PCT_FIXED_FLOOR ? `${(x * 100).toExponential(3)}%` : `${(x * 100).toFixed(6)}%`);
const gap = (from: number, to: number) => `${(lg(to) - lg(from)).toFixed(4)} nats`;

export interface CheckContext {
  planner: Planner;
  inst: ArenaInstance;
  out: Violation[];
  // A check that needs a capability the candidate lacks adds its id to `skipped` and does not run.
  can: Capabilities;
  skipped: InvariantId[];
}

const solve = (c: CheckContext, over: SolveOverrides = {}): Solved => run(c.planner, c.inst, over);

function report(c: CheckContext, invariant: InvariantId, from: number, to: number, detail: string) {
  c.out.push({ invariant, instance: c.inst.label, detail, nats: lg(to) - lg(from) });
}

function reportFlat(c: CheckContext, invariant: InvariantId, detail: string) {
  c.out.push({ invariant, instance: c.inst.label, detail });
}

// Solves a series of problems, each looser than the one before, and reports every step that lowers the score.
function monotone(id: InvariantId, c: CheckContext, axis: { label: string; over: SolveOverrides }[]) {
  let prev = -1;
  let prevLabel = '';
  for (const step of axis) {
    const p = solve(c, step.over).joint;
    if (prev >= 0 && dropped(prev, p)) {
      report(
        c,
        id,
        prev,
        p,
        `${step.label} gives ${pct(p)} but the more constrained ${prevLabel} gives ${pct(prev)} (${gap(prev, p)})`
      );
    }
    prev = p;
    prevLabel = step.label;
  }
}

export function checkA1Fuel(c: CheckContext) {
  monotone(
    'A1-fuel',
    c,
    [1, 1.05, 1.1, 1.25, 1.5, 2].map(m => ({
      label: `fuel x${m}`,
      over: { fuelCapacity: c.inst.fuelCapacity * m },
    }))
  );
}

export function checkA2Time(c: CheckContext) {
  monotone(
    'A2-time',
    c,
    [1, 1.05, 1.25, 1.5, 2].map(m => ({
      label: `time x${m}`,
      over: { timeCapacityPerSlot: Math.round(c.inst.timeCapacityPerSlot * m) },
    }))
  );
}

export function checkA9GoldenEggs(c: CheckContext) {
  const base = solve(c);
  const prices = craftUnitPrices(base.problem.dag, c.inst.previousCrafts);
  let anchor = 0;
  for (const t of base.judged.perTarget) {
    anchor += (prices.get(t.nodeId) ?? 0) * Math.max(0, t.expectedCrafts);
  }
  if (!(anchor > 0)) return;

  monotone('A9-golden-eggs', c, [
    ...[0.25, 0.5, 1, 2, 4].map(m => ({
      label: `golden eggs x${m}`,
      over: { craftBudget: { capacity: anchor * m, unitPrices: prices } } as SolveOverrides,
    })),
    { label: 'no golden egg cap', over: {} as SolveOverrides },
  ]);
}

const A10_SLEEP_HOURS = [12, 10, 8, 6, 4, 0];

export function checkA10Sleep(c: CheckContext) {
  // Every step but the last has a sleep window, so on an instance with a 2x window they need both at once.
  if (!c.can.sleepAware || (c.inst.eventWindowSeconds > 0 && !c.can.windowWithSleepAware)) {
    c.skipped.push('A10-sleep');
    return;
  }
  monotone(
    'A10-sleep',
    c,
    A10_SLEEP_HOURS.map(h => ({ label: `sleep=${h}h`, over: { sleepSeconds: h * 3600 } }))
  );
}

// A longer window can only help, since a launch inside the shorter one is inside the longer one too. The series runs
// from no window to past the horizon, whatever the instance's own window.
export function checkA11Window(c: CheckContext) {
  if (!c.can.windowAware || (c.inst.sleepSeconds > 0 && !c.can.windowWithSleepAware)) {
    c.skipped.push('A11-window');
    return;
  }
  const horizon = c.inst.timeCapacityPerSlot;
  const windows = [...new Set([0, 3600, 48 * 3600, Math.floor(horizon * 0.75), Math.ceil(horizon * 1.25)])]
    .filter(w => Number.isFinite(w) && w >= 0)
    .sort((a, b) => a - b);
  monotone(
    'A11-window',
    c,
    windows.map(w => ({
      label: w === 0 ? 'no 2x window' : `2x for ${+(w / 3600).toFixed(2)}h`,
      over: { eventWindowSeconds: w },
    }))
  );
}

export function checkA3Menu(c: CheckContext) {
  const full = solve(c).joint;
  for (const ship of spaceshipList) {
    if (!c.inst.config.shipVisibility[ship]) continue;
    const config = {
      ...c.inst.config,
      shipVisibility: { ...c.inst.config.shipVisibility, [ship]: false },
    };
    const sub = solve(c, { config }).joint;
    if (improved(full, sub)) {
      report(
        c,
        'A3-menu',
        full,
        sub,
        `hiding ${ei.MissionInfo.Spaceship[ship]} gives ${pct(sub)}, better than the full menu's ${pct(full)} (${gap(full, sub)})`
      );
    }
  }
}

function consumedNodeIds(dag: RecipeDAG): string[] {
  const consumed = new Set<string>();
  for (const node of dag.values()) {
    if (node.isLeaf) continue;
    for (const child of node.children) consumed.add(child.nodeId);
  }
  return [...consumed].sort();
}

export function checkA4Inventory(c: CheckContext) {
  const bare = solve(c);

  const consumed = consumedNodeIds(bare.problem.dag);

  const uniform = new Map<string, number>();
  for (const id of bare.problem.dag.keys()) {
    if (c.inst.targets.includes(id)) continue;
    uniform.set(id, 25);
  }

  const axis: { label: string; over: SolveOverrides }[] = [];
  if (consumed.length > 0) {
    const solo = consumed[c.inst.seed % consumed.length];
    axis.push({ label: `owning 25x ${solo} alone`, over: { ownedStock: new Map([[solo, 25]]) } });
  }
  axis.push({ label: 'owning 25x of every ingredient', over: { ownedStock: uniform } });

  for (const step of axis) {
    const p = solve(c, step.over).joint;
    if (dropped(bare.joint, p)) {
      report(
        c,
        'A4-inventory',
        bare.joint,
        p,
        `${step.label} gives ${pct(p)}, worse than owning nothing at ${pct(bare.joint)} (${gap(bare.joint, p)})`
      );
    }
  }
}

export function checkA5Effort(c: CheckContext) {
  const byPeriod = [...EFFORT_LEVELS].sort((a, b) => EFFORT_LAUNCH_PERIOD_SECONDS[b] - EFFORT_LAUNCH_PERIOD_SECONDS[a]);
  monotone(
    'A5-effort',
    c,
    byPeriod.map(e => ({ label: `effort=${e}`, over: { effort: e } }))
  );
}

export function checkA6Capacity(c: CheckContext) {
  monotone(
    'A6-zerog',
    c,
    [0, 3, 6, 10].map(lvl => ({
      label: `zero-g=${lvl}`,
      over: { config: { ...c.inst.config, epicResearchZerogLevel: lvl } },
    }))
  );
}

// Doubling up to the game's maximum of 30, with 29 added so that the top pair is one level apart.
const A7_CRAFTING_LEVELS = [1, 2, 4, 8, 16, 29, 30];

export function checkA7CraftingLevel(c: CheckContext) {
  monotone(
    'A7-crafting',
    c,
    A7_CRAFTING_LEVELS.map(lvl => ({ label: `crafting=${lvl}`, over: { craftingLevel: lvl } }))
  );
}

export function checkA8Targets(c: CheckContext) {
  if (c.inst.targets.length < 2) return;
  const full = solve(c).joint;
  for (let i = 0; i < c.inst.targets.length; i++) {
    const fewer = c.inst.targets.filter((_, k) => k !== i);
    const p = solve(c, { targets: fewer }).joint;
    if (dropped(full, p)) {
      report(
        c,
        'A8-targets',
        full,
        p,
        `dropping ${c.inst.targets[i]} gives ${pct(p)}, worse than keeping it at ${pct(full)} (${gap(full, p)})`
      );
    }
  }
}

export function checkB1OptionOrder(c: CheckContext) {
  const base = solve(c).joint;
  for (let s = 1; s <= SHUFFLE_SEEDS; s++) {
    const rng = mulberry32(c.inst.seed * 31 + s);
    const p = solve(c, {
      transformOptions: options => {
        const sh = options.slice();
        for (let i = sh.length - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [sh[i], sh[j]] = [sh[j], sh[i]];
        }
        return sh;
      },
    }).joint;
    if (differs(base, p, EXACT_NATS)) {
      report(
        c,
        'B1-option-order',
        base,
        p,
        `shuffle ${s} gives ${pct(p)} vs ${pct(base)} in the enumerated order (${gap(base, p)})`
      );
    }
  }
}

export function checkB2TargetOrder(c: CheckContext) {
  if (c.inst.targets.length < 2) return;
  const base = solve(c).joint;
  const reversed = solve(c, { targets: [...c.inst.targets].reverse() }).joint;
  if (differs(base, reversed, EXACT_NATS)) {
    report(
      c,
      'B2-target-order',
      base,
      reversed,
      `reversing the target list gives ${pct(reversed)} vs ${pct(base)} (${gap(base, reversed)})`
    );
  }
}

export function checkB3FuelScale(c: CheckContext) {
  const base = solve(c).joint;
  // Powers of two, so the rescale is exact in binary floating point and a failure means conditioning, not rounding.
  for (const k of [0.25, 4]) {
    const p = solve(c, {
      fuelCapacity: c.inst.fuelCapacity * k,
      transformOptions: options =>
        options.map(o => ({
          ...o,
          actualFuel: o.actualFuel * k,
          fuelByEgg: new Map([...o.fuelByEgg].map(([e, v]) => [e, v * k])),
        })),
    }).joint;
    if (differs(base, p, REBUILT_NATS)) {
      report(
        c,
        'B3-fuel-scale',
        base,
        p,
        `scaling every fuel cost and the tank by ${k} gives ${pct(p)} vs ${pct(base)} (${gap(base, p)})`
      );
    }
  }
}

export function checkB5Determinism(c: CheckContext) {
  // `fresh`, because a cached plan compared with itself would pass any planner.
  const first = solve(c, { fresh: true });
  const sig = signature(first);
  for (let k = 1; k < DETERMINISM_REPEATS; k++) {
    const again = solve(c, { fresh: true });
    if (signature(again) !== sig || again.joint !== first.joint) {
      report(
        c,
        'B5-determinism',
        first.joint,
        again.joint,
        `repeat ${k} returned a different plan (${pct(again.joint)} vs ${pct(first.joint)})`
      );
      return;
    }
  }
}

export function checkB6DuplicateOption(c: CheckContext) {
  const base = solve(c);
  if (base.problem.options.length === 0) return;
  const target = base.problem.options[Math.floor(base.problem.options.length / 2)];
  const duplicated = solve(c, {
    transformOptions: options => [...options, { ...target, id: `${target.id}::dup` }],
  });
  if (differs(base.joint, duplicated.joint, REBUILT_NATS)) {
    report(
      c,
      'B6-duplicate',
      base.joint,
      duplicated.joint,
      `duplicating ${target.ship.name} -> ${target.target ?? 'untargeted'} gives ${pct(duplicated.joint)} vs ${pct(base.joint)} (${gap(base.joint, duplicated.joint)})`
    );
  }
}

export function checkC0Contract(c: CheckContext) {
  const s = solve(c);
  for (const b of s.breaches) {
    reportFlat(c, 'C0-contract', b);
  }
}

// One misplaced launch can break every one after it, so only the first few faults are listed.
const CALENDAR_FAULTS_SHOWN = 5;

export function checkC1Feasibility(c: CheckContext) {
  const s = solve(c);
  const b = budgetsOf(s.problem, s.allocation);
  if (!fuelWithinCapacity(b.fuel, s.problem.fuelCapacity)) {
    reportFlat(
      c,
      'C1-feasibility',
      `plan burns ${b.fuel.toExponential(4)} fuel against a ${s.problem.fuelCapacity.toExponential(4)} tank`
    );
  }
  const sleepOn = s.day.sleepSeconds > 0;
  const windowOn = (s.day.eventWindowSeconds ?? 0) > 0;
  const calendar = s.result.calendar;
  // Without sleep, a calendar that verifies is itself an arrangement of the plan, and stricter than the packer's
  // because it times every launch. So the packer runs only without a calendar, or with a sleep window.
  if (sleepOn || calendar === undefined) {
    const nightsPerSlot = s.problem.nightsPerSlot;
    const slotText =
      nightsPerSlot === undefined
        ? `${s.problem.slots} slots of ${s.problem.timeCapacityPerSlot}s`
        : `${s.problem.slots} slots of ${s.problem.timeCapacityPerSlot}s waking and ${nightsPerSlot} night(s)`;
    const loadText =
      nightsPerSlot === undefined
        ? `${b.totalTime.toFixed(0)}s total`
        : `${b.totalTime.toFixed(0)}s and ${b.totalNights} night(s) total`;
    if (b.pack === 'undecided') {
      reportFlat(
        c,
        'C1-inconclusive',
        `packing undecided within the node budget (${b.totalTime.toFixed(0)}s over ${slotText})`
      );
    } else if (b.pack !== 'packs') {
      reportFlat(c, 'C1-feasibility', `plan does not pack into ${slotText} (${loadText})`);
    }
  }
  // A sleep window, a 2x window or a pad constrains when each launch goes up, so a plan without a calendar fails.
  if (calendar === undefined) {
    if (windowOn) reportFlat(c, 'C1-feasibility', 'no calendar returned for a problem with a 2x window');
    else if (s.day.fuelingRate !== undefined) {
      reportFlat(c, 'C1-feasibility', 'no calendar returned for a problem with a fueling pad');
    } else if (sleepOn && c.can.sleepAware) {
      reportFlat(c, 'C1-feasibility', 'no calendar returned for a problem with a sleep window');
    }
    return;
  }
  const faults = calendarFaults(calendar, s.problem.options, s.allocation, s.day);
  for (const f of faults.slice(0, CALENDAR_FAULTS_SHOWN)) reportFlat(c, 'C1-feasibility', `calendar: ${f}`);
  if (faults.length > CALENDAR_FAULTS_SHOWN) {
    reportFlat(c, 'C1-feasibility', `calendar: ... and ${faults.length - CALENDAR_FAULTS_SHOWN} more fault(s)`);
  }
}

export function checkC2Honesty(c: CheckContext) {
  const s = solve(c);
  if (!s.result.reported) return;
  const claimed = s.result.reported.jointProbability;
  const expected = s.joint;
  if (differs(claimed, expected, REBUILT_NATS)) {
    report(
      c,
      'C2-honesty',
      expected,
      claimed,
      `reported ${pct(claimed)} but an independent re-evaluation of the same allocation gives ${pct(expected)} (${gap(expected, claimed)})`
    );
  }
}

export function checkC3JointIsProduct(c: CheckContext) {
  const s = solve(c);
  if (!s.result.reported) return;
  const r = s.result.reported;
  if (r.perTarget.length !== s.problem.targets.length) return;
  const product = r.perTarget.reduce((a, p) => a * p, 1);
  if (differs(product, r.jointProbability, EXACT_NATS)) {
    report(
      c,
      'C3-joint-product',
      r.jointProbability,
      product,
      `reported jointProbability ${pct(r.jointProbability)} but the reported per-target factors multiply to ${pct(product)}`
    );
  }
}

export function checkM1M2SoloDominance(c: CheckContext) {
  if (c.inst.targets.length < 2) return;
  const joint = solve(c);
  if (joint.judged.perTarget.length !== c.inst.targets.length) {
    throw new Error(
      `arena: judged perTarget has ${joint.judged.perTarget.length} entries for ${c.inst.targets.length} target(s)`
    );
  }
  let product = 1;
  for (let i = 0; i < c.inst.targets.length; i++) {
    const t = c.inst.targets[i];
    const solo = solve(c, { targets: [t] }).joint;
    product *= solo;
    const fromJoint = joint.judged.perTarget[i].bestProbability;
    if (dropped(fromJoint, solo)) {
      report(
        c,
        'M2-projection',
        fromJoint,
        solo,
        `solo solve for ${t} reaches ${pct(solo)}, but the joint plan already reaches ${pct(fromJoint)} on it (${gap(fromJoint, solo)})`
      );
    }
  }
  if (improved(product, joint.joint)) {
    report(
      c,
      'M1-solo-product',
      product,
      joint.joint,
      `joint ${pct(joint.joint)} exceeds the product of solo optima ${pct(product)} (${gap(product, joint.joint)})`
    );
  }
}

export function checkM3UnionLowerBound(c: CheckContext) {
  const n = c.inst.targets.length;
  if (n < 2) return;
  const joint = solve(c);
  const oracleInst = oracleInstanceOf(joint.problem);

  const splits: number[][] = [new Array(n).fill(1 / n)];
  const skew = new Array(n).fill(0.5 / (n - 1));
  skew[c.inst.seed % n] = 0.5;
  splits.push(skew);

  for (const w of splits) {
    const union = new Array<number>(joint.problem.options.length).fill(0);
    for (let i = 0; i < n; i++) {
      const part = solve(c, {
        targets: [c.inst.targets[i]],
        fuelCapacity: c.inst.fuelCapacity * w[i],
        timeCapacityPerSlot: Math.floor(c.inst.timeCapacityPerSlot * w[i]),
      });
      part.allocation.forEach((count, idx) => {
        if (!(count > 0)) return;
        const o = part.problem.options[idx];
        // Variants of one launch share its ship and target, so nights, charge and variant have to match as well.
        const k = joint.problem.options.findIndex(
          q =>
            q.ship.missionTypeId === o.ship.missionTypeId &&
            q.targetAfxId === o.targetAfxId &&
            (q.nights ?? 0) === (o.nights ?? 0) &&
            q.actualTime === o.actualTime &&
            q.variant === o.variant
        );
        if (k >= 0) union[k] += count;
      });
    }
    if (!feasible(joint.problem, union)) continue;
    const p = evaluateAllocationJoint(oracleInst, union).jointProbability;
    if (improved(joint.joint, p)) {
      report(
        c,
        'M3-union',
        joint.joint,
        p,
        `union of per-target plans at split [${w.map(x => x.toFixed(2)).join(',')}] reaches ${pct(p)}, ` +
          `beating the joint solve's ${pct(joint.joint)} (${gap(joint.joint, p)})`
      );
    }
  }
}

// One edit to a plan: how many launches to add to each option, or remove when negative. An option may appear twice.
type Edit = [option: number, change: number][];

// Removes up to `KOPT_MAX_DELTA` launches of one held option and adds up to as many of another.
function* exchanges(alloc: readonly number[], held: readonly number[], addable: readonly number[]): Generator<Edit> {
  for (const i of held) {
    for (let k = 1; k <= Math.min(alloc[i], KOPT_MAX_DELTA); k++) {
      for (const j of addable) {
        if (i === j) continue;
        for (let m = 1; m <= KOPT_MAX_DELTA; m++) {
          yield [
            [i, -k],
            [j, m],
          ];
        }
      }
    }
  }
}

// Two exchanges at once, from two different held options, each adding as many launches as it removes.
function* doubleExchanges(
  alloc: readonly number[],
  held: readonly number[],
  addable: readonly number[]
): Generator<Edit> {
  for (let x = 0; x < held.length; x++) {
    for (let y = x + 1; y < held.length; y++) {
      const i1 = held[x];
      const i2 = held[y];
      for (const j1 of addable) {
        for (const j2 of addable) {
          if (j1 === j2) continue;
          for (let k1 = 1; k1 <= Math.min(alloc[i1], KOPT_MAX_DELTA); k1++) {
            for (let k2 = 1; k2 <= Math.min(alloc[i2], KOPT_MAX_DELTA); k2++) {
              // (j1, j2) and (j2, j1) give the same plan when both exchanges move the same count.
              if (k1 === k2 && j2 < j1) continue;
              yield [
                [i1, -k1],
                [j1, k1],
                [i2, -k2],
                [j2, k2],
              ];
            }
          }
        }
      }
    }
  }
}

// Searches the plan's neighborhood for an edit that improves it by more than `thresholdNats`: single exchanges, and
// with `arity` 4 double ones as well.
function kOpt(id: LocalOptimalityId, c: CheckContext, arity: 2 | 4, thresholdNats: number, maxEvals: number) {
  const s = solve(c);
  const alloc = s.allocation;
  const oracleInst = oracleInstanceOf(s.problem);
  const base = s.joint;
  if (!(base > 0)) return;

  const options = s.problem.options;
  const held: number[] = [];
  alloc.forEach((n, i) => n > 0 && held.push(i));
  if (held.length === 0) return;

  let addable: number[];
  if (arity === 2) {
    addable = options
      .map((_, i) => i)
      .filter(i => alloc[i] > 0 || options[i].targetAfxId !== ei.ArtifactSpec.Name.UNKNOWN);
  } else {
    // The held options first, then those sharing both a ship and a target with the plan, then those sharing one.
    const heldShips = new Set(held.map(i => options[i].ship.shipType));
    const heldTargets = new Set(held.map(i => options[i].targetAfxId));
    const adjacency = (i: number) =>
      (heldShips.has(options[i].ship.shipType) ? 1 : 0) + (heldTargets.has(options[i].targetAfxId) ? 1 : 0);
    addable = options
      .map((_, i) => i)
      .filter(i => alloc[i] > 0 || adjacency(i) > 0)
      .sort((a, b) => (alloc[b] > 0 ? 1 : 0) - (alloc[a] > 0 ? 1 : 0) || adjacency(b) - adjacency(a))
      .slice(0, KOPT4_MAX_CANDIDATES);
  }

  let evals = 0;
  let exhausted = false;
  let best: { p: number; alloc: number[]; edit: Edit | null } = {
    p: evaluateAllocationJointFloat(oracleInst, alloc),
    alloc,
    edit: null,
  };
  const search = (edits: Iterable<Edit>) => {
    for (const edit of edits) {
      if (evals >= maxEvals) {
        exhausted = true;
        return;
      }
      // Counted before the feasibility test, which runs the full packing search and is most of the cost.
      evals++;
      const a = alloc.slice();
      for (const [i, change] of edit) a[i] += change;
      if (!feasible(s.problem, a)) continue;
      const p = evaluateAllocationJointFloat(oracleInst, a);
      if (improved(best.p, p, thresholdNats)) best = { p, alloc: a, edit };
    }
  };
  search(exchanges(alloc, held, addable));
  if (arity === 4 && !exhausted) search(doubleExchanges(alloc, held, addable));

  if (best.edit) {
    const exact = evaluateAllocationJoint(oracleInst, best.alloc).jointProbability;
    const moves = best.edit
      .map(([i, d]) => `${d > 0 ? '+' : ''}${d} ${options[i].ship.name}->${options[i].target ?? 'untargeted'}`)
      .join(', ');
    report(c, id, base, exact, `${moves} improves ${pct(base)} to ${pct(exact)} (${gap(base, exact)})`);
  } else if (exhausted) {
    reportFlat(
      c,
      `${id}-inconclusive`,
      `search hit its ${maxEvals}-evaluation budget with ${held.length} held lines and ${addable.length} candidates; no improving move found, but the neighbourhood was not exhausted`
    );
  }
}

export function checkD1LocalOptimality(c: CheckContext) {
  // 1e-3 nats is about 0.1% of the joint probability.
  kOpt('D1-2opt', c, 2, 1e-3, 20_000);
}

export function checkD2DeepLocalOptimality(c: CheckContext) {
  kOpt('D2-4opt', c, 4, 5e-3, 25_000);
}

export type Check = (c: CheckContext) => void;

export const CHEAP_CHECKS: Check[] = [
  checkC0Contract,
  checkC1Feasibility,
  checkC2Honesty,
  checkC3JointIsProduct,
  checkB5Determinism,
  checkB1OptionOrder,
  checkB2TargetOrder,
  checkB3FuelScale,
  checkB6DuplicateOption,
  checkA1Fuel,
  checkA2Time,
  checkA3Menu,
  checkA4Inventory,
  checkA5Effort,
  checkA6Capacity,
  checkA7CraftingLevel,
  checkA8Targets,
  checkA9GoldenEggs,
  checkA10Sleep,
  checkA11Window,
  checkM1M2SoloDominance,
  checkM3UnionLowerBound,
];

export const DEEP_CHECKS: Check[] = [checkD1LocalOptimality, checkD2DeepLocalOptimality];

export interface CheckRun {
  violations: Violation[];
  // Checks that needed a capability the candidate lacks.
  skipped: InvariantId[];
}

export function runChecks(planner: Planner, inst: ArenaInstance, checks: Check[], can: Capabilities = {}): CheckRun {
  const out: Violation[] = [];
  const skipped: InvariantId[] = [];
  for (const check of checks) {
    try {
      check({ planner, inst, out, can, skipped });
    } catch (err) {
      out.push({
        invariant: `${check.name}-threw`,
        instance: inst.label,
        detail: `threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return { violations: out, skipped };
}
