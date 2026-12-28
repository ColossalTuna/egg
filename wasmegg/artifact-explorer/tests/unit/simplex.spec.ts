import { describe, expect, it } from 'vitest';
import { simplexMax } from 'lib/mission-optimizer/solver/simplex';
// The oracle's simplex works in exact BigInt rationals and shares no code with `simplexMax`.
import { Frac } from '../oracle/rational';
import { simplexMaximizeFull } from '../oracle/simplex';

const PREC = 9;

// The reference optimum comes from enumerating vertices: solve every set of n active constraints from Ax <= b and
// x >= 0. With n and m at most 5 that is at most C(10, 5) = 252 small systems.

interface Instance {
  A: number[][];
  b: number[];
  c: number[];
  // With r_i = max_j |A[i][j]|:
  spread: number; // max_i r_i / min_i r_i
  rhsRatio: number; // max_i b_i / r_i
}

function rowMagnitudes(A: number[][]): number[] {
  return A.map(row => row.reduce((mx, v) => Math.max(mx, Math.abs(v)), 0));
}

// Gaussian elimination with partial pivoting. Null when the system is singular to working precision; the rows arrive
// scaled to [-1, 1], so an absolute threshold decides that.
function solveSquare(M: number[][], rhs: number[]): number[] | null {
  const n = rhs.length;
  const a = M.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let i = col + 1; i < n; i++) {
      if (Math.abs(a[i][col]) > Math.abs(a[piv][col])) piv = i;
    }
    if (Math.abs(a[piv][col]) < 1e-11) return null;
    [a[col], a[piv]] = [a[piv], a[col]];
    for (let i = 0; i < n; i++) {
      if (i === col) continue;
      const f = a[i][col] / a[col][col];
      if (f === 0) continue;
      for (let j = col; j <= n; j++) a[i][j] -= f * a[col][j];
    }
  }
  return a.map((row, i) => row[n] / row[i]);
}

// An upper bound on the optimum, from the positive row 0: b_0 * max_j(c_j / A_0j). Errors are measured against it
// because the optimum itself can be near zero.
function objectiveScale(inst: Instance): number {
  let ratio = 0;
  for (let j = 0; j < inst.c.length; j++) {
    if (inst.A[0][j] > 0) ratio = Math.max(ratio, inst.c[j] / inst.A[0][j]);
  }
  return ratio * inst.b[0];
}

// The best objective over all feasible vertices. x = 0 is always one of them.
function bruteForceOptimum(inst: Instance): number {
  const { A, b, c } = inst;
  const m = A.length;
  const n = c.length;

  // All constraints as `g·x <= h`, each row normalized because their raw magnitudes are up to fifteen decades apart.
  const g: number[][] = [];
  const h: number[] = [];
  const mags = rowMagnitudes(A);
  for (let i = 0; i < m; i++) {
    const s = mags[i] > 0 ? mags[i] : 1;
    g.push(A[i].map(v => v / s));
    h.push(b[i] / s);
  }
  for (let j = 0; j < n; j++) {
    const row = new Array<number>(n).fill(0);
    row[j] = -1;
    g.push(row);
    h.push(0);
  }
  const total = g.length;

  let best = -Infinity;
  const pick = new Array<number>(n);
  const choose = (start: number, k: number) => {
    if (k === n) {
      const x = solveSquare(
        pick.map(i => g[i]),
        pick.map(i => h[i])
      );
      if (!x || x.some(v => !Number.isFinite(v))) return;
      for (let i = 0; i < total; i++) {
        let act = 0;
        for (let j = 0; j < n; j++) act += g[i][j] * x[j];
        // Rounding in the activity grows with the vertex's own magnitude.
        const scale = Math.max(1, Math.abs(h[i]), ...x.map(Math.abs));
        if (act - h[i] > 1e-7 * scale) return;
      }
      let obj = 0;
      for (let j = 0; j < n; j++) obj += c[j] * x[j];
      if (obj > best) best = obj;
      return;
    }
    for (let i = start; i < total; i++) {
      pick[k] = i;
      choose(i + 1, k + 1);
    }
  };
  choose(0, 0);
  return best;
}

// For instances whose vertices are too large (up to about 1e18) for the slack test above to be accurate.
function exactOptimum(inst: Instance): number {
  return simplexMaximizeFull(
    inst.A.map(row => row.map(Frac.fromNumber)),
    inst.b.map(Frac.fromNumber),
    inst.c.map(Frac.fromNumber)
  ).objective.toNumber();
}

// A copy of `mulberry32` in `tests/oracle/generate.ts`, whose imports would load the whole loot dataset here.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Arm = 'well-scaled' | 'badly-scaled' | 'badly-scaled objective' | 'degenerate' | 'rhs-dominant';

// b >= 0 makes x = 0 feasible, and a positive row 0 bounds the problem. The other rows are sparse with mixed signs,
// like the craft conservation rows.
function makeInstance(rng: () => number, arm: Arm): Instance {
  const n = 2 + Math.floor(rng() * 4); // 2..5 vars
  const m = 2 + Math.floor(rng() * 4); // 2..5 rows
  const decades = arm === 'badly-scaled' ? 15 : 1; // spread of the row magnitudes

  const mag: number[] = [];
  if (arm === 'badly-scaled') {
    // Both ends of the range are always present.
    mag.push(decades, 0);
    for (let i = 2; i < m; i++) mag.push(rng() * decades);
  } else {
    for (let i = 0; i < m; i++) mag.push(rng() * decades);
  }

  const A: number[][] = [];
  for (let i = 0; i < m; i++) {
    const scale = Math.pow(10, mag[i]);
    const row: number[] = [];
    for (let j = 0; j < n; j++) {
      if (i === 0) row.push((0.1 + rng() * 0.9) * scale);
      else if (rng() < 0.3) row.push(0);
      else row.push((rng() * 2 - 1) * scale);
    }
    if (i > 0) row[Math.floor(rng() * n)] = (rng() < 0.5 ? -1 : 1) * (0.1 + rng() * 0.9) * scale;
    A.push(row);
  }

  // A row can have a right-hand side of 1e18 and coefficients near 1, like a large budget against unit prices.
  const rhsDecades = arm === 'rhs-dominant' ? 18 : 0;
  const b: number[] = [];
  for (let i = 0; i < m; i++) {
    const scale = Math.pow(10, mag[i] + rng() * rhsDecades);
    // Zero right-hand sides make many rows active at x = 0, which causes ratio-test ties and degenerate pivots. The
    // real conservation rows are often zero.
    const zero = arm === 'degenerate' ? rng() < 0.8 : i > 0 && rng() < 0.3;
    b.push(zero ? 0 : rng() * 10 * scale);
  }
  if (b[0] === 0) b[0] = Math.pow(10, mag[0]);

  // The solver scales the objective separately from the rows, so its spread is tested separately.
  const cDecades = arm === 'badly-scaled objective' ? 15 : 3;
  const c: number[] = [];
  for (let j = 0; j < n; j++) c.push(rng() < 0.15 ? 0 : Math.pow(10, rng() * cDecades - cDecades / 2));

  const mags = rowMagnitudes(A);
  const lo = Math.min(...mags);
  const hi = Math.max(...mags);
  const rhsRatio = Math.max(...b.map((bi, i) => (mags[i] > 0 ? bi / mags[i] : 0)));
  return { A, b, c, spread: lo > 0 ? hi / lo : Infinity, rhsRatio };
}

interface Disagreement {
  arm: Arm;
  seed: number;
  kind: 'primal-sign' | 'primal-feas' | 'objective-mismatch' | 'suboptimal' | 'superoptimal' | 'threw';
  rel: number;
  detail: string;
}

const REL = 1e-6;

// Solves `inst`, adds every way the answer is wrong to `out`, and returns whether the optimum is nonzero.
function check(arm: Arm, seed: number, inst: Instance, out: Disagreement[]): boolean {
  const { A, b, c } = inst;
  const m = A.length;
  const n = c.length;
  const report = (kind: Disagreement['kind'], rel: number, detail: string) =>
    out.push({ arm, seed, kind, rel, detail });

  let res;
  try {
    res = simplexMax(A, b, c);
  } catch (err) {
    report('threw', Infinity, String(err));
    return false;
  }
  const x = res.primal;
  const xMax = x.reduce((mx, v) => Math.max(mx, Math.abs(v)), 0);
  const mags = rowMagnitudes(A);

  for (let j = 0; j < n; j++) {
    if (x[j] < -REL * Math.max(1, xMax)) {
      report('primal-sign', -x[j] / Math.max(1, xMax), `x[${j}]=${x[j]}`);
    }
  }
  for (let i = 0; i < m; i++) {
    let ax = 0;
    for (let j = 0; j < n; j++) ax += A[i][j] * x[j];
    const scale = Math.max(Math.abs(b[i]), mags[i] * xMax, Number.MIN_VALUE);
    const rel = (ax - b[i]) / scale;
    if (rel > REL) report('primal-feas', rel, `row ${i}: ${ax} > ${b[i]}`);
  }

  let cx = 0;
  for (let j = 0; j < n; j++) cx += c[j] * x[j];
  const objErr = Math.abs(cx - res.objective) / Math.max(Math.abs(cx), Math.abs(res.objective), Number.MIN_VALUE);
  if (objErr > REL) report('objective-mismatch', objErr, `c·x=${cx} reported=${res.objective}`);

  const truth = arm === 'rhs-dominant' ? exactOptimum(inst) : bruteForceOptimum(inst);
  const scale = objectiveScale(inst);
  const short = (truth - res.objective) / scale;
  const detail = `reported ${res.objective}, vertex optimum ${truth}`;
  if (short > REL) report('suboptimal', short, detail);
  // Better than every vertex means the basis left the polytope.
  if (-short > REL) report('superoptimal', -short, detail);
  return truth > REL * scale;
}

describe('simplexMax on hand-checked LPs', () => {
  it('solves a trivial one-variable problem', () => {
    const r = simplexMax([[1]], [5], [1]);
    expect(r.objective).toBeCloseTo(5, PREC);
    expect(r.primal[0]).toBeCloseTo(5, PREC);
    expect(r.status).toBe('optimal');
  });

  it('finds a vertex that needs multiple pivots', () => {
    // max 5x+4y s.t. 6x+4y <= 24, x+2y <= 6 -> x=3, y=1.5, obj=21
    const r = simplexMax(
      [
        [6, 4],
        [1, 2],
      ],
      [24, 6],
      [5, 4]
    );
    expect(r.objective).toBeCloseTo(21, PREC);
    expect(r.primal[0]).toBeCloseTo(3, PREC);
    expect(r.primal[1]).toBeCloseTo(1.5, PREC);
  });

  it('leaves a variable at zero when its column cannot pay for itself', () => {
    // max x + y s.t. x + 4y <= 4: a unit of the row buys four times as much x as y.
    const r = simplexMax([[1, 4]], [4], [1, 1]);
    expect(r.objective).toBeCloseTo(4, PREC);
    expect(r.primal[0]).toBeCloseTo(4, PREC);
    expect(r.primal[1]).toBeCloseTo(0, PREC);
  });

  it('throws when the LP is unbounded', () => {
    // The row constrains only y.
    expect(() => simplexMax([[0, 1]], [1], [1, 0])).toThrow(/unbounded/);
    // A negative coefficient does not bound x either: raising x loosens the row.
    expect(() =>
      simplexMax(
        [
          [-1, 1],
          [0, 1],
        ],
        [1, 1],
        [1, 0]
      )
    ).toThrow(/unbounded/);
  });

  it('holds the optimum across a 1e14 row spread', () => {
    // Scaled 2x + y <= 6 with x + y <= 4: 3x + 2y peaks at (2, 2), value 10.
    const r = simplexMax(
      [
        [2e14, 1e14],
        [1, 1],
      ],
      [6e14, 4],
      [3, 2]
    );
    expect(r.objective).toBeCloseTo(10, PREC);
    expect(r.primal[0]).toBeCloseTo(2, PREC);
    expect(r.primal[1]).toBeCloseTo(2, PREC);
  });

  it('holds the optimum with an objective 1e14 times the rows', () => {
    // The polytope and vertex of the previous test, with the objective 1e14 times larger.
    const r = simplexMax(
      [
        [2, 1],
        [1, 1],
      ],
      [6, 4],
      [3e14, 2e14]
    );
    expect(r.objective / 1e14).toBeCloseTo(10, PREC);
    expect(r.primal[0]).toBeCloseTo(2, PREC);
    expect(r.primal[1]).toBeCloseTo(2, PREC);
  });

  it("survives Beale's cycling example", () => {
    // Dantzig pricing with a naive tie-break cycles on this one forever, and the iteration cap would throw.
    const r = simplexMax(
      [
        [0.25, -60, -0.04, 9],
        [0.5, -90, -0.02, 3],
        [0, 0, 1, 0],
      ],
      [0, 0, 1],
      [0.75, -150, 0.02, -6]
    );
    expect(r.objective).toBeCloseTo(0.05, PREC);
    expect(r.primal[2]).toBeCloseTo(1, PREC);
  });
});

// Zero and infinite scales must not produce NaN tableau entries or objectives.
describe('simplexMax degenerate scales', () => {
  it('accepts an all-zero objective', () => {
    const r = simplexMax(
      [
        [1, 1],
        [2, 1],
      ],
      [4, 6],
      [0, 0]
    );
    expect(r.objective).toBe(0);
    expect(r.primal.every(Number.isFinite)).toBe(true);
  });

  it('accepts an objective coefficient of Infinity', () => {
    // Scaling the objective by its largest coefficient would divide by Infinity here and give x = 0 and NaN.
    const r = simplexMax([[1, 1]], [5], [1, Infinity]);
    expect(r.primal[1]).toBeCloseTo(5, PREC);
    expect(r.objective).toBe(Infinity);
  });

  it('accepts an all-zero constraint row', () => {
    // An item nothing produces or consumes has such a row. It comes first because a NaN ratio wins the ratio test only
    // when it is met before a real candidate.
    const r = simplexMax(
      [
        [0, 0],
        [1, 4],
      ],
      [0, 4],
      [1, 1]
    );
    expect(r.objective).toBeCloseTo(4, PREC);
    expect(r.primal[0]).toBeCloseTo(4, PREC);
  });

  it('accepts a row whose right-hand side is infinite', () => {
    // The infinite row constrains nothing, so the answer is the other row's.
    const r = simplexMax(
      [
        [1, 1],
        [1, 4],
      ],
      [Infinity, 4],
      [1, 1]
    );
    expect(r.objective).toBeCloseTo(4, PREC);
    expect(r.primal[0]).toBeCloseTo(4, PREC);
  });

  it('keeps rows independent when one is 1e300 times the other', () => {
    // x + y <= 4 at scale 1e300, with x + 2y <= 6.
    const r = simplexMax(
      [
        [1e300, 1e300],
        [1, 2],
      ],
      [4e300, 6],
      [1, 1]
    );
    expect(r.objective).toBeCloseTo(4, PREC);
  });
});

describe('simplexMax when the right-hand side dwarfs the coefficients', () => {
  it('keeps a constraint whose rhs is a billion times its coefficients', () => {
    // max x + y s.t. x + y <= 1e9. Scaling the row by max(|A|, |b|) would push both coefficients under the pivot floor
    // and lose the constraint.
    const r = simplexMax([[1, 1]], [1e9], [1, 1]);
    expect(r.objective).toBeCloseTo(1e9, PREC);
    expect(r.status).toBe('optimal');
  });

  it('prices a column whose own coefficient is 1e-9 of the row it lives in', () => {
    // max x s.t. 1e-9x + y <= 1, x + y <= 1e9. The second row binds, and its right-hand side is much larger than its
    // coefficients.
    const r = simplexMax(
      [
        [1e-9, 1],
        [1, 1],
      ],
      [1, 1e9],
      [1, 0]
    );
    expect(r.objective).toBeCloseTo(1e9, PREC);
    expect(r.status).toBe('optimal');
  });

  it('reports a basis it could not prove optimal as stalled', () => {
    // max x s.t. 1e-9x + y <= 1, -x + y <= 1. Only the first row bounds x, at 1e9, but its 1e-9 is under the pivot
    // floor that the second row's -1 sets, so no row can leave. The point is feasible and 0 is only a lower bound,
    // which nothing but `status` tells the caller.
    const r = simplexMax(
      [
        [1e-9, 1],
        [-1, 1],
      ],
      [1, 1],
      [1, 0]
    );
    expect(r.status).toBe('stalled');
    expect(r.objective).toBe(0);
    expect(r.primal).toEqual([0, 0]);
  });
});

describe('simplexMax ratio-test ties', () => {
  // Rows 0 and 1 both bind x at 4; row 2 misses by 1e-6, which is outside the tie band. Of the tied rows the lowest
  // basis index leaves, so the solver pivots on 1e-3 instead of 1, and the answer must still be exact.
  const A = [
    [1e-3, 1],
    [1, 1],
    [1, 0],
  ];
  const b = [4e-3, 4, 4 + 1e-6];
  const c = [3, 2];

  it('stays exact when the tie is split onto the smaller pivot', () => {
    const r = simplexMax(A, b, c);
    expect(r.objective).toBeCloseTo(12, PREC);
    expect(r.primal[0]).toBeCloseTo(4, PREC);
    expect(r.primal[1]).toBeCloseTo(0, PREC);
  });

  it('gives the same answer whichever order the tied rows arrive in', () => {
    // Comparing rows pairwise within an epsilon is not transitive, so its choice would depend on the order. The solver
    // finds the minimum ratio first and compares every row with that.
    const order = [2, 1, 0];
    const r = simplexMax(
      order.map(i => A[i]),
      order.map(i => b[i]),
      c
    );
    expect(r.objective).toBeCloseTo(12, PREC);
    expect(r.primal[0]).toBeCloseTo(4, PREC);
  });
});

describe('simplexMax input validation', () => {
  // The starting basis is feasible only for b >= 0. Unchecked, a negative entry would return an infeasible point and a
  // NaN would return x = 0.
  it('rejects a negative right-hand side', () => {
    expect(() => simplexMax([[1, 1]], [-1], [1, 1])).toThrow(/b\[0\] must be >= 0/);
  });

  it('rejects NaN in b, A and c', () => {
    expect(() => simplexMax([[1, 1]], [NaN], [1, 1])).toThrow(/b\[0\] must be >= 0/);
    expect(() => simplexMax([[1, NaN]], [1], [1, 1])).toThrow(/A\[0\]\[1\] is NaN/);
    expect(() => simplexMax([[1, 1]], [1], [1, NaN])).toThrow(/c\[1\] is NaN/);
  });
});

describe('simplexMax against an independent optimum (randomized)', () => {
  it.each<[Arm, number, number]>([
    ['well-scaled', 0x51e6ce7, 2000],
    ['badly-scaled', 0x9cae1ed, 2000],
    ['badly-scaled objective', 0x0b1ec71e, 2000],
    ['degenerate', 0xde6e7a7e, 2000],
    ['rhs-dominant', 0x6b5d0117, 2000],
  ])('agrees with the independent optimum on %s instances', (arm, seed, n) => {
    const rng = mulberry32(seed);
    const out: Disagreement[] = [];
    let nontrivial = 0;
    let maxSpread = 0;
    let maxRhsRatio = 0;
    for (let k = 0; k < n; k++) {
      const inst = makeInstance(rng, arm);
      maxSpread = Math.max(maxSpread, Number.isFinite(inst.spread) ? inst.spread : 0);
      maxRhsRatio = Math.max(maxRhsRatio, inst.rhsRatio);
      if (check(arm, k, inst, out)) nontrivial++;
    }
    console.log(
      `[simplex ${arm}] ${nontrivial}/${n} with a nonzero optimum, max row spread ` +
        `${maxSpread.toExponential(2)}, max b/row ratio ${maxRhsRatio.toExponential(2)}`
    );
    // If every optimum were zero, x = 0 would pass everything.
    expect(nontrivial).toBeGreaterThanOrEqual(n / 4);
    if (arm === 'badly-scaled') expect(maxSpread).toBeGreaterThan(1e12);
    if (arm === 'rhs-dominant') expect(maxRhsRatio).toBeGreaterThan(1e12);
    // The first eight in full, for a readable failure, then the count of all of them.
    expect(out.slice(0, 8)).toEqual([]);
    expect(out.length).toBe(0);
  });
});
