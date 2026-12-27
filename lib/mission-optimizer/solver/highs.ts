// HiGHS as WebAssembly (`highs`, lovasoa/highs-js): the loader, the LP text a model is written to, and the solution
// text it is read from. See SPEC.md section 8.

import highsLoader from 'highs';
import wasmUrl from 'highs/runtime?url';
import { INF, SOLVER_OPTIONS, SOLVER_RETRY_OPTIONS, type MilpModel, type MilpSolution, type MilpSolve } from './types';

// A browser or worker fetches `wasmUrl` as it is. Under Node it is a `/@fs/...` path the loader opens as a file, so the
// prefix comes off, and on Windows so does the slash it leaves ahead of the drive letter (`/@fs/C:/...`).
const wasmLocation = (() => {
  if (typeof self !== 'undefined' || !wasmUrl.startsWith('/@fs/')) return wasmUrl;
  const path = wasmUrl.slice('/@fs'.length);
  return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
})();

let cached: Promise<MilpSolve> | null = null;

// `solve` returns the text of HiGHS's *pretty* solution writer, which keeps about six significant digits: an integer
// column of 1234567 comes back as 1234570, above its own bound. The raw writer keeps full precision, but the binding
// has no call that returns its text. `solve` looks `Highs_writeSolutionPretty` up on the module each time, so wrapping
// that function lets the raw writer run first on the same handle and print to stdout, which reaches the loader's
// `print`. If the binding changes shape, or nothing parses, the pretty values stand.
interface HighsModule {
  cwrap(name: string, returns: 'number', args: string[]): (...args: (number | string)[]) => number;
  Highs_writeSolutionPretty?: (handle: number, file: string) => number;
}

let printed: string[] | null = null;
let rawLines: string[] | null = null;

function captureRawSolutions(highs: unknown): void {
  const binding = highs as HighsModule;
  const pretty = binding.Highs_writeSolutionPretty;
  if (typeof binding.cwrap !== 'function' || typeof pretty !== 'function') return;
  const writeRaw = binding.cwrap('Highs_writeSolution', 'number', ['number', 'string']);
  const setBool = binding.cwrap('Highs_setBoolOptionValue', 'number', ['number', 'string', 'number']);
  binding.Highs_writeSolutionPretty = (handle, file) => {
    // An empty file name means stdout, which HiGHS writes through its logger, so both logging options have to be on.
    printed = [];
    try {
      setBool(handle, 'output_flag', 1);
      setBool(handle, 'log_to_console', 1);
      writeRaw(handle, '');
    } catch {
      printed = null;
    } finally {
      setBool(handle, 'output_flag', 0);
      setBool(handle, 'log_to_console', 0);
    }
    rawLines = printed;
    printed = null;
    return pretty(handle, file);
  };
}

export function loadHighs(): Promise<MilpSolve> {
  cached ??= highsLoader({
    locateFile: () => wasmLocation,
    print: (line: string) => printed?.push(line),
  } as Parameters<typeof highsLoader>[0])
    .then((highs): MilpSolve => {
      captureRawSolutions(highs);
      return (model, limits) => {
        // Outside the `try`, so that a bug in `writeLp` is not reported as a failed solve.
        const lp = writeLp(model);
        let raw: RawHighsSolution;
        rawLines = null;
        try {
          raw = highs.solve(lp, {
            ...SOLVER_OPTIONS,
            ...(limits.retry && SOLVER_RETRY_OPTIONS),
            mip_max_nodes: limits.maxNodes,
            mip_rel_gap: limits.relGap,
          } as Parameters<typeof highs.solve>[1]);
        } catch (error: unknown) {
          // HiGHS can throw "HiGHS error -1" out of `Highs_run` on a model it reads without complaint. `failure` tells
          // `solve.ts` to try once more; a second failure is an error, not an empty plan (SPEC.md section 8).
          const failure = error instanceof Error ? error.message : String(error);
          return { status: 'unknown', failure, objective: 0, columnValues: new Float64Array(model.columnCount) };
        }
        const exact = rawLines && rawPrimal(rawLines);
        rawLines = null;
        return readSolution(model, raw, exact);
      };
    })
    .catch((error: unknown) => {
      cached = null;
      throw error;
    });
  return cached;
}

// `String` gives the shortest form that parses back to the same double, and the LP reader takes its exponents.
function num(value: number): string {
  if (value >= INF) return '+inf';
  if (value <= -INF) return '-inf';
  return String(value);
}

function term(coefficient: number, column: number): string {
  return coefficient < 0 ? ` - ${num(-coefficient)} x${column}` : ` + ${num(coefficient)} x${column}`;
}

const TERMS_PER_LINE = 8;
const INTEGERS_PER_LINE = 16;

function pushExpression(out: string[], label: string, terms: readonly string[]): void {
  out.push(` ${label}:${terms[0]}`);
  for (let i = 1; i < terms.length; i += TERMS_PER_LINE) out.push(terms.slice(i, i + TERMS_PER_LINE).join(''));
}

function writeLp(model: MilpModel): string {
  const out: string[] = ['Maximize'];

  const objective: string[] = [];
  for (let j = 0; j < model.columnCount; j++) {
    if (model.objective[j] !== 0) objective.push(term(model.objective[j], j));
  }
  // The format has no syntax for an empty objective.
  if (objective.length === 0) objective.push(' 0 x0');
  pushExpression(out, 'obj', objective);

  out.push('Subject To');
  for (let r = 0; r < model.rowCount; r++) {
    const start = model.offsets[r];
    const end = r + 1 < model.rowCount ? model.offsets[r + 1] : model.indices.length;
    if (end <= start) continue;
    const terms: string[] = [];
    for (let k = start; k < end; k++) terms.push(term(model.values[k], model.indices[k]));

    const lo = model.rowLower[r];
    const up = model.rowUpper[r];
    // A row with two different finite bounds is written once for each.
    const relations: string[] = [];
    if (lo === up) {
      relations.push(`= ${num(lo)}`);
    } else {
      if (up < INF) relations.push(`<= ${num(up)}`);
      if (lo > -INF) relations.push(`>= ${num(lo)}`);
    }
    relations.forEach((relation, i) => {
      pushExpression(out, `${model.rowNames[r]}_${i}`, terms);
      out.push(` ${relation}`);
    });
  }

  out.push('Bounds');
  for (let j = 0; j < model.columnCount; j++) {
    const lo = model.columnLower[j];
    const up = model.columnUpper[j];
    if (lo === 0 && up >= INF) continue; // the format's default
    if (lo <= -INF && up >= INF) out.push(` x${j} free`);
    else out.push(` ${num(lo)} <= x${j} <= ${num(up)}`);
  }

  const integers: string[] = [];
  for (let j = 0; j < model.columnCount; j++) {
    if (model.columnIsInteger[j]) integers.push(`x${j}`);
  }
  if (integers.length > 0) {
    out.push('General');
    for (let i = 0; i < integers.length; i += INTEGERS_PER_LINE) {
      out.push(` ${integers.slice(i, i + INTEGERS_PER_LINE).join(' ')}`);
    }
  }

  out.push('End');
  return out.join('\n');
}

interface RawHighsSolution {
  Status: string;
  ObjectiveValue: number;
  Columns: Record<string, { Primal?: number; Index?: number }>;
}

// Every status the wasm build can report (`highs/types.d.ts`). A primal alone does not make a plan: 'Unbounded' comes
// back with one, a point on a ray.
const STATUS: Readonly<Record<string, MilpSolution['status']>> = {
  Optimal: 'optimal',
  Empty: 'optimal',
  Infeasible: 'infeasible',
  // HiGHS could not tell which; there is no plan either way.
  'Primal infeasible or unbounded': 'infeasible',
  Unbounded: 'unbounded',
  // The search stopped early and may still carry an incumbent, so `readSolution` checks for a primal. 'Unknown' is
  // what this build reports for a MIP that ran out of nodes (SPEC.md section 7).
  Unknown: 'feasible',
  'Bound on objective reached': 'feasible',
  'Target for objective reached': 'feasible',
  'Time limit reached': 'feasible',
  'Iteration limit reached': 'feasible',
  // The solve failed. A primal left over from one of these is not a plan.
  'Not Set': 'unknown',
  'Load error': 'unknown',
  'Model error': 'unknown',
  'Presolve error': 'unknown',
  'Solve error': 'unknown',
  'Postsolve error': 'unknown',
};

// The primal column values in HiGHS's raw solution text, by column name; null when there are none or the text does not
// parse. The block is "# Primal solution values", a status line ("None" without a primal), "Objective <v>",
// "# Columns <n>", then n lines of "<name> <value>".
function rawPrimal(lines: readonly string[]): Map<string, number> | null {
  const start = lines.lastIndexOf('# Primal solution values');
  if (start < 0 || lines[start + 1] === 'None') return null;
  let i = start + 2;
  if (lines[i]?.startsWith('Objective')) i++;
  const header = /^# Columns (\d+)$/.exec(lines[i] ?? '');
  if (!header) return null;
  const n = Number(header[1]);
  const values = new Map<string, number>();
  for (let k = 1; k <= n; k++) {
    const parts = (lines[i + k] ?? '').trim().split(/\s+/);
    if (parts.length !== 2) return null;
    const v = parts[1] === 'inf' ? Infinity : parts[1] === '-inf' ? -Infinity : Number(parts[1]);
    if (Number.isNaN(v)) return null;
    values.set(parts[0], v);
  }
  return values;
}

// Below this the pretty value is kept. Pretty is good to about 5e-7 relative and raw to about 1e-13 absolute, so raw is
// the more precise from about 2e-7 up. The raw text prints a scale LP's score of 1e-14 as 0, which would mark a
// reachable target unscorable.
const PRETTY_BELOW = 1e-6;

function readSolution(model: MilpModel, solution: RawHighsSolution, exact: Map<string, number> | null): MilpSolution {
  // Read by column name. The reported `Index` is the column's position in the LP text, not in the model.
  const columnValues = new Float64Array(model.columnCount);
  let hasPrimal = false;
  for (const [name, column] of Object.entries(solution.Columns)) {
    if (typeof column.Primal !== 'number') continue;
    const j = Number(name.slice(1));
    if (!Number.isInteger(j) || j < 0 || j >= model.columnCount) continue;
    columnValues[j] = Math.abs(column.Primal) < PRETTY_BELOW ? column.Primal : (exact?.get(name) ?? column.Primal);
    hasPrimal = true;
  }

  // A status missing from the table, as a newer HiGHS might report, is read as stopping early.
  const mapped = STATUS[solution.Status] ?? 'feasible';
  const status = mapped === 'feasible' && !hasPrimal ? 'unknown' : mapped;

  return { status, objective: solution.ObjectiveValue, columnValues };
}
