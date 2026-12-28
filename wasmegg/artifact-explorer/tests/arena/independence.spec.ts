// The harness and the candidates must not share code, or an error in the shared part would go unseen. These tests read
// the import statements. See ARENA.md, "Rules".

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ARENA = __dirname;
const TESTS = resolve(ARENA, '..');
const SRC = resolve(TESTS, '../src');
const LIB = resolve(TESTS, '../../../lib/mission-optimizer');
const LIB_SPEC = 'lib/mission-optimizer';
// The explorer's own barrel, which re-exports `LIB`.
const APP_LIB = join(SRC, 'lib');
// The unit specs' helpers. `optimize` in `spec-helpers.ts` runs the shipped planner.
const UNIT = join(TESTS, 'unit');
const SOLVERS = join(ARENA, 'solvers');

function readSource(rel: string): string {
  return readFileSync(resolve(ARENA, rel), 'utf8');
}

function importsOf(source: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*import\s[^;]*?from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) out.push(m[1]);
  const bare = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  while ((m = bare.exec(source)) !== null) out.push(m[1]);
  const dynamic = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynamic.exec(source)) !== null) out.push(m[1]);
  const reexport = /(?:^|\n)\s*export\s[^;]*?from\s+['"]([^'"]+)['"]/g;
  while ((m = reexport.exec(source)) !== null) out.push(m[1]);
  return out;
}

// Without `import type` and `export type` statements, which bring in no code. An inline `import { type X }` still
// counts.
function valueImportsOf(source: string): string[] {
  const withoutTypeImports = source
    .replace(/(?:^|\n)\s*import\s+type\s[^;]*?;/g, '\n')
    .replace(/(?:^|\n)\s*export\s+type\s[^;]*?from\s+['"][^'"]+['"]\s*;/g, '\n');
  return importsOf(withoutTypeImports);
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

function resolveSpec(fromFile: string, spec: string): string | null {
  const bare = spec.split('?')[0];
  let base: string;
  if (bare.startsWith('@/')) base = join(SRC, bare.slice(2));
  else if (bare === LIB_SPEC || bare.startsWith(`${LIB_SPEC}/`)) base = join(LIB, bare.slice(LIB_SPEC.length));
  else if (bare.startsWith('./') || bare.startsWith('../')) base = resolve(dirname(fromFile), bare);
  else return null;
  for (const candidate of [base, `${base}.ts`, join(base, 'index.ts'), `${base}.vue`, `${base}.json`]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function within(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

function libModules(): string[] {
  return walk(LIB)
    .filter(p => !p.endsWith('.spec.ts'))
    .map(p => relative(LIB, p).split(sep).join('/'))
    .sort();
}

// The arena without its candidates, registry and specs.
const HARNESS_FILES = [
  'calendar.ts',
  'capacity.ts',
  'contract.ts',
  'harness.ts',
  'instances.ts',
  'invariants.ts',
  'pack-feasibility.ts',
  'scorecard.ts',
  'sleep.ts',
];

// The planner and everything that depends on it, which is what the arena measures. The harness must not run any of it.
const IMPLEMENTATION = [
  'capacity.ts', // the 2x variants; the arena has its own `capacity.ts`
  'objective.ts', // the objective and its derivative; the judge has its own
  'optimizer-client.ts',
  'optimizer-core.ts',
  'optimizer-cost.ts', // craft prices; `harness.ts` has its own `craftUnitPrices`
  'fueling.ts', // the pad's rate by tank size; `instances.ts` has its own table
  'optimizer-request.ts', // fills in a request with `optimizer-cost.ts` and `fueling.ts`
  'optimizer-tree.ts',
  'optimizer-views.ts',
  'optimizer-worker-protocol.ts',
  'optimizer.worker.ts',
  'schedule-settings.ts',
  'sleep.ts', // the sleep variants and budgets; the arena has its own `sleep.ts`
  'solver/days.ts',
  'solver/evaluator.ts', // the solver's judge; the arena's is `../oracle/evaluate.ts`
  'solver/highs.ts',
  'solver/layout.ts',
  'solver/layout-draft.ts',
  'solver/layout-pad.ts',
  'solver/layout-slot.ts',
  'solver/milp.ts',
  'solver/model.ts',
  'solver/pad.ts', // the pad's schedule; the arena checks the pad in `calendar.ts`
  'solver/simplex.ts',
  'solver/solve.ts',
  'solver/types.ts',
  'solver/verify.ts', // the solver's calendar verifier; the arena's is `calendar.ts`
  'useOptimizerSolve.ts',
];

// Game data, problem construction and types. The harness states its problems with these, and none of them decides
// anything about a plan.
const PROBLEM_SURFACE = [
  'artifact-catalog.ts',
  'effort.ts',
  'index.ts',
  'loot-data.d.ts',
  'loot-json.ts',
  'loot.ts',
  'missions.ts',
  'player-data.ts',
  'problem-inputs.ts',
  'types.ts',
];

// The candidates allowed to import production code, and only from `lib/mission-optimizer/solver/`: each wraps the
// shipped solver. The shim test below checks that they contain no solving of their own.
const SHIM_ENTRIES = [join(SOLVERS, 'highs', 'index.ts')];
const SHIMS_MAY_IMPORT = join(LIB, 'solver');

describe('arena independence', () => {
  it('the lib/mission-optimizer classification is exhaustive and has no dead entries', () => {
    const classified = [...IMPLEMENTATION, ...PROBLEM_SURFACE].sort();
    expect(new Set(classified).size).toBe(classified.length);
    expect(classified).toEqual(libModules());
    expect(IMPLEMENTATION).toContain('optimizer-core.ts');
    expect(IMPLEMENTATION.filter(m => m.startsWith('solver/')).length).toBeGreaterThan(0);
  });

  it('the harness imports no solver implementation', () => {
    const forbidden = new Set(IMPLEMENTATION.map(m => join(LIB, m)));
    const offenders: string[] = [];
    for (const file of HARNESS_FILES) {
      const from = resolve(ARENA, file);
      for (const spec of valueImportsOf(readSource(file))) {
        const target = resolveSpec(from, spec);
        if (target !== null && forbidden.has(target)) offenders.push(`${file} imports ${spec}`);
        if (spec.includes('/solvers/') || spec.includes('./solvers') || spec.includes('registry')) {
          offenders.push(`${file} imports ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the harness names no solver', () => {
    // Only `registry.ts` may. Comments are not checked.
    const offenders: string[] = [];
    for (const file of HARNESS_FILES) {
      const src = stripComments(readSource(file));
      if (/\bhighs\b/.test(src)) offenders.push(`${file} mentions a solver id`);
    }
    expect(offenders).toEqual([]);
  });

  it('no solver imports the judge, the feasibility rule or the checks', () => {
    const forbidden = [
      'evaluate',
      'pack-feasibility',
      'invariants',
      'scorecard',
      'harness',
      'instances',
      '/sleep',
      '/calendar',
      '/capacity',
    ];
    const offenders: string[] = [];
    for (const path of walk(SOLVERS)) {
      for (const spec of valueImportsOf(readFileSync(path, 'utf8'))) {
        if (forbidden.some(bad => spec.includes(bad))) {
          offenders.push(`${path.slice(ARENA.length + 1)} imports ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('candidates re-derive everything: no value import from lib/mission-optimizer or tests/unit', () => {
    // Types are allowed, because they bring in no code. `tests/unit` is excluded because its helpers run the shipped
    // planner, and a candidate using it would be the shipped planner measured against itself.
    const offenders: string[] = [];
    for (const path of walk(SOLVERS)) {
      const rel = path.slice(SOLVERS.length + 1);
      for (const spec of valueImportsOf(readFileSync(path, 'utf8'))) {
        const target = resolveSpec(path, spec);
        if (target === null || !(within(LIB, target) || within(APP_LIB, target) || within(UNIT, target))) continue;
        if (SHIM_ENTRIES.includes(path) && within(SHIMS_MAY_IMPORT, target)) continue;
        offenders.push(`${rel} imports ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the shim entries are shims and nothing more', () => {
    for (const entry of SHIM_ENTRIES) {
      expect(existsSync(entry), `${entry} is listed as a shim but does not exist`).toBe(true);
      const code = readFileSync(entry, 'utf8')
        .split('\n')
        .filter(line => !/^\s*(\/\/|$)/.test(line))
        .join('\n');
      expect(code.length, entry).toBeLessThan(700);
      expect(/\bfor\s*\(|\bwhile\s*\(|\bfunction\b/.test(code), entry).toBe(false);
      // The entry points `optimizer-core.ts` uses.
      expect(code, entry).toContain("from 'lib/mission-optimizer/solver/solve'");
      expect(code, entry).toContain("from 'lib/mission-optimizer/solver/highs'");
    }
  });

  it('production never imports the arena', () => {
    // Nor anything else in `tests/`.
    const offenders: string[] = [];
    for (const root of [LIB, APP_LIB]) {
      for (const path of walk(root)) {
        for (const spec of importsOf(readFileSync(path, 'utf8'))) {
          const target = resolveSpec(path, spec);
          if (target !== null && within(TESTS, target)) {
            offenders.push(`${relative(root, path)} imports ${spec}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the feasibility rule stands alone', () => {
    // C1 and every edit of D1 and D2 are judged by it.
    expect(importsOf(readSource('pack-feasibility.ts'))).toEqual([]);
  });

  it('the sleep model stands alone', () => {
    // It decides what a launch costs once the player sleeps.
    expect(importsOf(readSource('sleep.ts'))).toEqual([]);
  });

  it('the capacity model stands alone', () => {
    // It decides what a doubled launch yields.
    expect(importsOf(readSource('capacity.ts'))).toEqual([]);
  });

  it('the calendar verifier stands alone', () => {
    // If it shared a rule with the solver's layout or verifier (`lib/mission-optimizer/solver/verify.ts`), an error in
    // that rule would pass both.
    expect(importsOf(readSource('calendar.ts'))).toEqual([]);
    const code = stripComments(readSource('calendar.ts'));
    expect(/verify|layout|slotFault/.test(code)).toBe(false);
  });

  it('every registered solver has a distinct id', () => {
    return import('./registry').then(({ SOLVERS: registered }) => {
      const ids = registered.map(s => s.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.every(id => /^[a-z0-9-]+$/.test(id))).toBe(true);
    });
  });
});
