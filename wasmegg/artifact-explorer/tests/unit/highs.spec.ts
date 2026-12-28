// `highs.ts` writes a model as LP text and reads HiGHS's answer back. Each answer is checked against the model in
// memory, so an error in the text shows as a wrong answer.

import { describe, expect, it } from 'vitest';
import { INF, type MilpModel, type MilpSolve } from 'lib/mission-optimizer/solver/types';
import { loadHighs } from 'lib/mission-optimizer/solver/highs';

const solve: MilpSolve = await loadHighs();

interface Row {
  // [column, coefficient]. Pairs rather than an object, whose integer-like keys would always enumerate sorted.
  terms: [number, number][];
  lower: number;
  upper: number;
}

function model(
  columns: { lower: number; upper: number; integer?: boolean; objective?: number }[],
  rows: Row[]
): MilpModel {
  const offsets: number[] = [];
  const indices: number[] = [];
  const values: number[] = [];
  for (const row of rows) {
    offsets.push(indices.length);
    for (const [column, coefficient] of row.terms) {
      indices.push(column);
      values.push(coefficient);
    }
  }
  return {
    columnCount: columns.length,
    columnLower: Float64Array.from(columns.map(c => c.lower)),
    columnUpper: Float64Array.from(columns.map(c => c.upper)),
    columnIsInteger: Uint8Array.from(columns.map(c => (c.integer ? 1 : 0))),
    objective: Float64Array.from(columns.map(c => c.objective ?? 0)),
    rowCount: rows.length,
    // `writeLp` names each LP row after this; the production names come from `Rows.begin`.
    rowNames: rows.map((_, i) => `row_${i}`),
    rowLower: Float64Array.from(rows.map(r => r.lower)),
    rowUpper: Float64Array.from(rows.map(r => r.upper)),
    offsets: Int32Array.from(offsets),
    indices: Int32Array.from(indices),
    values: Float64Array.from(values),
  };
}

const TOL = 1e-6;
// Enough to solve every model here to optimality.
const LIMITS = { maxNodes: 1000, relGap: 1e-9 };

function expectSatisfies(m: MilpModel, x: Float64Array): void {
  for (let j = 0; j < m.columnCount; j++) {
    expect(x[j], `column ${j} lower bound`).toBeGreaterThanOrEqual(m.columnLower[j] - TOL);
    expect(x[j], `column ${j} upper bound`).toBeLessThanOrEqual(m.columnUpper[j] + TOL);
    if (m.columnIsInteger[j]) {
      expect(Math.abs(x[j] - Math.round(x[j])), `column ${j} integrality`).toBeLessThan(TOL);
    }
  }
  for (let r = 0; r < m.rowCount; r++) {
    const start = m.offsets[r];
    const end = r + 1 < m.rowCount ? m.offsets[r + 1] : m.indices.length;
    let activity = 0;
    for (let k = start; k < end; k++) activity += m.values[k] * x[m.indices[k]];
    const scale = Math.max(1, Math.abs(m.rowLower[r]), Math.abs(m.rowUpper[r]));
    expect(activity, `row ${r} lower bound`).toBeGreaterThanOrEqual(m.rowLower[r] - TOL * scale);
    expect(activity, `row ${r} upper bound`).toBeLessThanOrEqual(m.rowUpper[r] + TOL * scale);
  }
}

function objectiveOf(m: MilpModel, x: Float64Array): number {
  let total = 0;
  for (let j = 0; j < m.columnCount; j++) total += m.objective[j] * x[j];
  return total;
}

describe('the LP-format writer round-trips the model', () => {
  it('carries bounds, integrality and an upper-bounded row', () => {
    const m = model(
      [
        { lower: 0, upper: 3, integer: true, objective: 1 },
        { lower: 0, upper: 10, integer: true, objective: 1 },
      ],
      [
        {
          terms: [
            [0, 1],
            [1, 2],
          ],
          lower: -INF,
          upper: 4,
        },
      ]
    );
    const solution = solve(m, LIMITS);
    expect(solution.status).toBe('optimal');
    expectSatisfies(m, solution.columnValues);
    expect(solution.objective).toBeCloseTo(3, 6);
    expect(objectiveOf(m, solution.columnValues)).toBeCloseTo(solution.objective, 6);
  });

  it('carries equality rows, negative coefficients and a free column', () => {
    // The first row has the shape of the real model's score rows.
    const m = model(
      [
        { lower: 0, upper: 5, integer: true },
        { lower: 0, upper: 5, integer: true },
        { lower: -INF, upper: INF, objective: 1 },
      ],
      [
        {
          terms: [
            [2, 1],
            [0, -2],
            [1, -3],
          ],
          lower: 0,
          upper: 0,
        },
        {
          terms: [
            [0, 1],
            [1, 1],
          ],
          lower: -INF,
          upper: 4,
        },
        {
          terms: [
            [0, 1],
            [1, -1],
          ],
          lower: 0,
          upper: INF,
        },
      ]
    );
    const solution = solve(m, LIMITS);
    expect(solution.status).toBe('optimal');
    expectSatisfies(m, solution.columnValues);
    expect(solution.objective).toBeCloseTo(10, 6);
  });

  it('keeps coefficients from 1e-7 to 1e7 in one model', () => {
    // The rows stand for a slot row in raw seconds, a fuel row and two cuts of very different slope.
    const m = model(
      [
        { lower: 0, upper: 100, integer: true },
        { lower: -INF, upper: 0, objective: 1 },
      ],
      [
        { terms: [[0, 1234.5678]], lower: -INF, upper: 2592000 },
        { terms: [[0, 0.001371742112482853]], lower: -INF, upper: 1 },
        {
          terms: [
            [1, 1],
            [0, -1e-7],
          ],
          lower: -INF,
          upper: -3.5e-6,
        },
        {
          terms: [
            [1, 1],
            [0, -1e7],
          ],
          lower: -INF,
          upper: 4.25,
        },
      ]
    );
    const solution = solve(m, LIMITS);
    expect(solution.status).toBe('optimal');
    expectSatisfies(m, solution.columnValues);
    expect(objectiveOf(m, solution.columnValues)).toBeCloseTo(solution.objective, 6);
  });

  it('reports an unbounded objective as unbounded', () => {
    // HiGHS still returns a point, somewhere along the ray, so only the status tells it from an optimum.
    const m = model([{ lower: 0, upper: INF, objective: 1 }], [{ terms: [[0, 1]], lower: 0, upper: INF }]);
    expect(solve(m, LIMITS).status).toBe('unbounded');
  });

  it('keeps the incumbent of a search stopped on its node limit', () => {
    // This HiGHS build reports `Unknown`, and not a node limit, for a search that hit one. The point that comes with it
    // is an answer.
    const columns = Array.from({ length: 24 }, (_, j) => ({
      lower: 0,
      upper: 1,
      integer: true,
      objective: 1000 + j * 7.13,
    }));
    const m = model(columns, [
      { terms: columns.map((c, j) => [j, c.objective!] as [number, number]), lower: -INF, upper: 6421.5 },
    ]);
    const solution = solve(m, { ...LIMITS, maxNodes: 1 });
    expect(['feasible', 'optimal']).toContain(solution.status);
    expectSatisfies(m, solution.columnValues);
    expect(solution.objective).toBeGreaterThan(0);
  });

  it('reports an infeasible model as infeasible', () => {
    const m = model(
      [{ lower: 2, upper: 5, integer: true, objective: 1 }],
      [{ terms: [[0, 1]], lower: -INF, upper: 1 }]
    );
    expect(solve(m, LIMITS).status).toBe('infeasible');
  });
});
