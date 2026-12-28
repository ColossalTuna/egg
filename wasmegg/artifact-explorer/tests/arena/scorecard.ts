// Runs a sweep and formats its scorecard. ARENA.md, "Reading the scorecard", explains the output. Quality is the mean
// log10 of the judged joint probability, which spans 1e-1 to 1e-19.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { unsupported, type ArenaSolver, type PlanResult } from './contract';
import { run, takeLayoutTally, type LayoutTally } from './harness';
import { generateInstance, type ArenaInstance } from './instances';
import { runChecks, type Check, type InvariantId, type Violation, type ViolationId } from './invariants';

export interface InstanceResult {
  seed: number;
  label: string;
  targets: number;
  options: number;
  joint: number;
  // The unperturbed solve alone; `checkMs` is the whole check set.
  solveMs: number;
  checkMs: number;
  violations: Violation[];
  // Why the instance was not solved (`unsupported` in `contract.ts`). Such an instance counts as neither clean nor
  // failing. Absent: it was solved.
  skipped?: string;
  // Checks that needed a capability the candidate lacks.
  skippedChecks: InvariantId[];
  // What the candidate reported about laying out its unperturbed plan (`layoutStats`): the joint probability before
  // layout, by its own judge, and the launches trimmed and demoted since. Not scored. Absent: it reported nothing.
  layout?: { plannedLog10?: number; trimmed: number; demoted: number };
}

export interface SweepResult {
  solverId: string;
  description: string;
  instances: InstanceResult[];
  totalMs: number;
  // Over every fresh solve of the sweep, the checks' included.
  layout: LayoutTally;
}

function unsolved(inst: ArenaInstance, outcome: Pick<InstanceResult, 'violations' | 'skipped'>): InstanceResult {
  return {
    seed: inst.seed,
    label: inst.label,
    targets: inst.targets.length,
    options: 0,
    joint: 0,
    solveMs: 0,
    checkMs: 0,
    ...outcome,
    skippedChecks: [],
  };
}

export function sweep(
  solver: ArenaSolver,
  seeds: number[],
  checks: Check[],
  onInstance?: (r: InstanceResult) => void
): SweepResult {
  const instances: InstanceResult[] = [];
  const started = Date.now();
  takeLayoutTally(solver.plan);
  for (const seed of seeds) {
    const inst = generateInstance(seed);
    const skip = unsupported(solver, inst);
    if (skip !== undefined) {
      const r = unsolved(inst, { violations: [], skipped: skip });
      instances.push(r);
      onInstance?.(r);
      continue;
    }
    let solved;
    try {
      solved = run(solver.plan, inst);
    } catch (err) {
      const detail = `solver threw: ${err instanceof Error ? err.message : String(err)}`;
      instances.push(unsolved(inst, { violations: [{ invariant: 'C0-contract', instance: inst.label, detail }] }));
      continue;
    }
    const t0 = Date.now();
    const { violations, skipped } = runChecks(solver.plan, inst, checks, solver);
    const r: InstanceResult = {
      seed,
      label: inst.label,
      targets: inst.targets.length,
      options: solved.problem.options.length,
      joint: solved.joint,
      solveMs: solved.elapsedMs,
      checkMs: Date.now() - t0,
      violations,
      skippedChecks: skipped,
      ...(solved.result.layoutStats && { layout: reportedLayout(solved.result.layoutStats) }),
    };
    instances.push(r);
    onInstance?.(r);
  }
  return {
    solverId: solver.id,
    description: solver.description,
    instances,
    totalMs: Date.now() - started,
    layout: takeLayoutTally(solver.plan),
  };
}

const log10 = (p: number) => (p > 0 ? Math.log10(p) : -Infinity);

function reportedLayout(stats: NonNullable<PlanResult['layoutStats']>): NonNullable<InstanceResult['layout']> {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const planned = stats.plannedLogJoint;
  return {
    ...(typeof planned === 'number' && !Number.isNaN(planned) && { plannedLog10: planned / Math.LN10 }),
    trimmed: n(stats.launchesTrimmed),
    demoted: n(stats.launchesDemoted),
  };
}

interface InvariantTally {
  invariant: ViolationId;
  count: number;
  instances: number;
  worstNats: number;
  // A positive probability became exactly 0, and the reverse.
  collapses: number;
  rescues: number;
}

function tally(r: SweepResult): InvariantTally[] {
  const byId = new Map<string, InvariantTally>();
  for (const inst of r.instances) {
    const seen = new Set<string>();
    for (const v of inst.violations) {
      const t = byId.get(v.invariant) ?? {
        invariant: v.invariant,
        count: 0,
        instances: 0,
        worstNats: 0,
        collapses: 0,
        rescues: 0,
      };
      t.count++;
      if (!seen.has(v.invariant)) {
        t.instances++;
        seen.add(v.invariant);
      }
      if (v.nats !== undefined) {
        if (v.nats === -Infinity) t.collapses++;
        else if (v.nats === Infinity) t.rescues++;
        else if (Number.isFinite(v.nats) && Math.abs(v.nats) > Math.abs(t.worstNats)) {
          t.worstNats = v.nats;
        }
      }
      byId.set(v.invariant, t);
    }
  }
  return [...byId.values()].sort((a, b) => b.count - a.count);
}

function pad(s: string | number, n: number, right = false): string {
  const str = String(s);
  return right ? str.padStart(n) : str.padEnd(n);
}

export function formatScorecard(r: SweepResult): string {
  const ran = r.instances.filter(i => i.skipped === undefined);
  return [
    ...headerLines(r, ran),
    ...violationLines(r),
    ...latencyLines(ran),
    ...layoutTallyLines(r.layout),
    ...deliveredLines(ran),
    ...qualityLines(ran),
  ].join('\n');
}

function headerLines(r: SweepResult, ran: InstanceResult[]): string[] {
  const skippedInstances = r.instances.length - ran.length;
  const total = ran.reduce((a, i) => a + i.violations.length, 0);
  const clean = ran.filter(i => i.violations.length === 0).length;
  const lines = [
    '',
    `=== ${r.solverId} ===`,
    `    ${r.description}`,
    `    ${r.instances.length} instances` +
      (skippedInstances > 0 ? ` (${skippedInstances} skipped)` : '') +
      `, ${(r.totalMs / 1000).toFixed(1)}s total, ` +
      `${total} violation(s), ${clean}/${ran.length} instances clean`,
  ];
  if (skippedInstances > 0) {
    const reasons = [...new Set(r.instances.map(i => i.skipped).filter(Boolean))].join('; ');
    lines.push(`    skipped ${skippedInstances} instance(s), not solved: ${reasons}`);
  }
  const skippedChecks = new Map<string, number>();
  for (const i of ran) for (const id of i.skippedChecks) skippedChecks.set(id, (skippedChecks.get(id) ?? 0) + 1);
  for (const [id, n] of skippedChecks) {
    lines.push(`    skipped ${id} on ${n} instance(s): candidate does not support what it needs`);
  }
  return lines;
}

function violationLines(r: SweepResult): string[] {
  const rows = tally(r);
  if (rows.length === 0) return ['    no violations'];
  const lines = [
    '',
    `    ${pad('invariant', 22)}${pad('count', 7, true)}${pad('instances', 11, true)}${pad('worst finite', 16, true)}${pad('to/from zero', 16, true)}`,
  ];
  for (const row of rows) {
    const worst = row.worstNats === 0 ? '-' : `${row.worstNats.toFixed(4)} nats`;
    const zeros = [
      row.collapses > 0 ? `${row.collapses}x p->0` : '',
      row.rescues > 0 ? `${row.rescues}x 0->p` : '',
    ].filter(Boolean);
    lines.push(
      `    ${pad(row.invariant, 22)}${pad(row.count, 7, true)}${pad(row.instances, 11, true)}${pad(worst, 16, true)}${pad(zeros.join(' ') || '-', 16, true)}`
    );
  }
  return lines;
}

function latencyLines(ran: InstanceResult[]): string[] {
  if (ran.length === 0) return [];
  const solveTimes = ran.map(i => i.solveMs).sort((a, b) => a - b);
  const quantile = (f: number) => solveTimes[Math.min(solveTimes.length - 1, Math.floor(f * solveTimes.length))];
  const max = solveTimes[solveTimes.length - 1];
  return [
    '',
    `    solve latency: median ${quantile(0.5).toFixed(0)}ms, p90 ${quantile(0.9).toFixed(0)}ms, max ${max.toFixed(0)}ms`,
  ];
}

function layoutTallyLines(t: LayoutTally): string[] {
  if (t.solves === 0) return [];
  return [
    `    layout (candidate-reported, ${t.solves} fresh solve(s)): ${t.plansTrimmed} plan(s) trimmed, ` +
      `${t.launchesTrimmed} launch(es) dropped (${t.overnightTrimmed} overnight), ${t.layoutSolves} layout MILP(s) ` +
      `(${t.marginResolves} margin re-solve(s)), ${t.verifierRetries} verifier retr${t.verifierRetries === 1 ? 'y' : 'ies'}` +
      `, ${t.plansDemoted} plan(s) demoted, ${t.launchesDemoted} doubled launch(es) flown at 1x` +
      `, ${t.launchesPromoted} 1x launch(es) inside the window flown doubled`,
  ];
}

// What each unperturbed plan promised before layout, by the candidate's own figure, against what the harness scored.
function deliveredLines(ran: InstanceResult[]): string[] {
  const laidOut = ran.flatMap(i => (i.layout ? [{ label: i.label, joint: i.joint, ...i.layout }] : []));
  if (laidOut.length === 0) return [];
  const lines = [
    '',
    `    ${pad('instance', 12)}${pad('planned log10', 15, true)}${pad('delivered log10', 17, true)}${pad('gap', 9, true)}` +
      `${pad('trimmed', 9, true)}${pad('demoted', 9, true)}`,
  ];
  let gaps = 0;
  let gapSum = 0;
  let trimmed = 0;
  let demoted = 0;
  for (const i of laidOut) {
    const planned = i.plannedLog10;
    const delivered = log10(i.joint);
    const gap = planned !== undefined && Number.isFinite(planned) ? planned - delivered : NaN;
    if (Number.isFinite(gap)) {
      gaps++;
      gapSum += gap;
    }
    trimmed += i.trimmed;
    demoted += i.demoted;
    lines.push(
      `    ${pad(i.label, 12)}${pad(planned === undefined ? '-' : planned.toFixed(3), 15, true)}` +
        `${pad(delivered.toFixed(3), 17, true)}${pad(Number.isFinite(gap) ? gap.toFixed(3) : '-', 9, true)}` +
        `${pad(i.trimmed, 9, true)}${pad(i.demoted, 9, true)}`
    );
  }
  lines.push(
    `    unperturbed plans: ${trimmed} launch(es) trimmed, ${demoted} demoted` +
      (gaps > 0 ? `; mean planned-minus-delivered ${(gapSum / gaps).toFixed(4)} log10 over ${gaps}` : '')
  );
  return lines;
}

function qualityLines(ran: InstanceResult[]): string[] {
  const scoring = ran.filter(i => i.joint > 0);
  if (scoring.length === 0) return [];
  const zero = ran.length - scoring.length;
  const meanLog = scoring.reduce((a, i) => a + log10(i.joint), 0) / scoring.length;
  return [
    `    quality: mean log10(joint) ${meanLog.toFixed(3)} over ${scoring.length} scoring instance(s)` +
      (zero > 0 ? `, ${zero} at exactly 0` : ''),
  ];
}

// Head-to-head on the unperturbed instances. A positive log10 delta means `b` found the better plan.
export function formatComparison(a: SweepResult, b: SweepResult): string {
  const lines: string[] = [];
  lines.push('');
  lines.push(`=== ${b.solverId} vs ${a.solverId} (plan quality on the unperturbed instance) ===`);
  lines.push('');
  const w = Math.max(16, a.solverId.length + 2, b.solverId.length + 2);
  lines.push(
    `    ${pad('instance', 12)}${pad('T', 4, true)}${pad('opts', 7, true)}${pad(a.solverId, w, true)}${pad(b.solverId, w, true)}${pad('delta log10', 14, true)}`
  );

  const bySeed = new Map(a.instances.map(i => [i.seed, i]));
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let sumDelta = 0;
  let counted = 0;
  for (const ib of b.instances) {
    const ia = bySeed.get(ib.seed);
    if (!ia) continue;
    if (ia.skipped !== undefined || ib.skipped !== undefined) {
      lines.push(`    ${pad(ib.label, 12)}${pad(ib.targets, 4, true)}    skipped (${ib.skipped ?? ia.skipped})`);
      continue;
    }
    const la = log10(ia.joint);
    const lb = log10(ib.joint);
    let delta: string;
    if (!Number.isFinite(la) && !Number.isFinite(lb)) {
      delta = 'both 0';
      ties++;
    } else if (!Number.isFinite(la)) {
      delta = '+inf';
      wins++;
    } else if (!Number.isFinite(lb)) {
      delta = '-inf';
      losses++;
    } else {
      const d = lb - la;
      delta = d.toFixed(4);
      sumDelta += d;
      counted++;
      if (d > 1e-9) wins++;
      else if (d < -1e-9) losses++;
      else ties++;
    }
    lines.push(
      `    ${pad(ib.label, 12)}${pad(ib.targets, 4, true)}${pad(ib.options, 7, true)}` +
        `${pad(ia.joint.toExponential(3), w, true)}${pad(ib.joint.toExponential(3), w, true)}${pad(delta, 14, true)}`
    );
  }
  lines.push('');
  lines.push(
    `    ${b.solverId} better on ${wins}, worse on ${losses}, tied on ${ties}` +
      (counted > 0
        ? `; mean delta ${(sumDelta / counted).toFixed(4)} log10 over ${counted} comparable instance(s)`
        : '')
  );
  return lines.join('\n');
}

export function writeResults(dir: string, r: SweepResult): string {
  const path = resolve(dir, `${r.solverId}.json`);
  mkdirSync(dirname(path), { recursive: true });
  // `JSON.stringify` writes `null` for an infinity.
  writeFileSync(
    path,
    JSON.stringify(r, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v), 2)
  );
  return path;
}
