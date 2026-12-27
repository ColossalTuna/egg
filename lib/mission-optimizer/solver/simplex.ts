// Dense primal simplex for the judge's craft LP: maximize c.x subject to A x <= b, x >= 0. It throws on a negative b_i,
// which would make the slack basis infeasible, and on NaN in A, b or c.
//
// The craft LP does not go through HiGHS because that shifts the plan's reported value (`emit` in `solve.ts`) by 1.06e-6
// to 3.56e-6 nats, which fails the arena's C2-honesty check on 11 of 18 instances. The plans themselves are unchanged.
// See https://github.com/ColossalTuna/egg/issues/52.
//
// Pricing is Dantzig's rule. After a streak of degenerate pivots it switches for good to Bland's rule, which cannot
// cycle. Bland's rule from the start is finite too, but has exceeded the iteration cap in practice.
//
// Each row is divided by its largest |A[i][j]|, and the objective by its largest |c[j]|, because the pivot and price
// tolerances are absolute. Against raw numbers they accept rounding noise as a pivot, which destroys the basis, or price
// an improving column as noise, which returns a suboptimal point as 'optimal'. |b_i| must stay out of the row's factor:
// a dominant b_i would shrink the coefficients under the pivot floor, and the ratio test would then skip the
// constraint. The rhs therefore keeps the row's whole range, and every tolerance applied to it is relative.

// 'stalled' means the entering column has no pivot above the floor. The point is feasible and its objective is a valid
// lower bound, but it is not proven optimal.
type SimplexStatus = 'optimal' | 'stalled';

export interface SimplexSolution {
  primal: number[];
  objective: number;
  status: SimplexStatus;
}

// A reduced cost above -this is rounding noise, not an improving column.
const PRICE_TOL = 1e-9;
// A pivot element this far below the largest entry in its column is noise.
const PIVOT_REL = 1e-7;
// Floor under PIVOT_REL, for a column that is entirely tiny.
const PIVOT_ABS = 1e-9;
// Ratios this close to the smallest one, relative to it, are the same vertex.
const RATIO_TIE = 1e-9;
// Rounding leaves the rhs slightly negative on degenerate pivots. Within this fraction of `rhsScale` it is clamped to 0;
// beyond it the basis is infeasible.
const FEAS_REL = 1e-7;
// Objective gain below this fraction of the objective's own size is a degenerate pivot.
const IMPROVE_REL = 1e-12;

// The column that enters the basis, or -1 at an optimum. Dantzig's rule takes the most negative price, Bland's the first
// negative one.
function enteringColumn(prices: Float64Array, columns: number, bland: boolean): number {
  let enter = -1;
  let best = -PRICE_TOL;
  for (let j = 0; j < columns; j++) {
    if (prices[j] < best) {
      best = prices[j];
      enter = j;
      if (bland) break;
    }
  }
  return enter;
}

// The row that leaves the basis: the first constraint the entering column runs into. -1 when the column has positive
// entries but none above the pivot floor.
function leavingRow(T: readonly Float64Array[], basis: readonly number[], enter: number, rhs: number): number {
  const m = basis.length;
  let colMax = 0;
  for (let i = 0; i < m; i++) colMax = Math.max(colMax, Math.abs(T[i][enter]));
  const pivotFloor = Math.max(PIVOT_ABS, colMax * PIVOT_REL);

  const ratioOf = (i: number) => Math.max(0, T[i][rhs]) / T[i][enter];
  let minRatio = Infinity;
  let candidate = false;
  let anyPositive = false;
  for (let i = 0; i < m; i++) {
    const a = T[i][enter];
    if (a > 0) anyPositive = true;
    if (a <= pivotFloor) continue;
    candidate = true;
    minRatio = Math.min(minRatio, ratioOf(i));
  }
  if (!candidate) {
    // Positive entries under the floor do not mean an unbounded ray. The floor scales with the largest magnitude in the
    // column, so one large negative entry can lift it above every positive one.
    if (!anyPositive) throw new Error('simplex: LP is unbounded');
    return -1;
  }

  // Among the rows tied for the smallest ratio, the lowest basis index leaves, as Bland's rule needs. The minimum is
  // found first because pairwise comparison within a tolerance is not transitive, so its answer would depend on the
  // order of the rows.
  const tieBand = minRatio + RATIO_TIE * Math.max(1, minRatio);
  let leave = -1;
  for (let i = 0; i < m; i++) {
    if (T[i][enter] <= pivotFloor || ratioOf(i) > tieBand) continue;
    if (leave === -1 || basis[i] < basis[leave]) leave = i;
  }
  return leave;
}

export function simplexMax(
  A: readonly (readonly number[])[],
  b: readonly number[],
  c: readonly number[]
): SimplexSolution {
  const m = A.length;
  const n = c.length;
  // Tableau columns: the n variables, the m slacks, then the rhs. Row m is the objective.
  const rhs = n + m;
  const width = rhs + 1;

  let cScale = 0;
  for (let j = 0; j < n; j++) {
    if (Number.isNaN(c[j])) throw new Error(`simplex: c[${j}] is NaN`);
    cScale = Math.max(cScale, Math.abs(c[j]));
  }
  if (!(cScale > 0) || !Number.isFinite(cScale)) cScale = 1;

  // The largest rhs the tableau has held. Cancelling two entries of size R leaves an error of order R * eps, which stays
  // in the row through every later pivot, so feasibility is judged against this and not the current entries.
  let rhsScale = 1;

  const T: Float64Array[] = [];
  for (let i = 0; i < m; i++) {
    if (!(b[i] >= 0)) throw new Error(`simplex: b[${i}] must be >= 0, got ${b[i]}`);
    const row = new Float64Array(width);
    let s = 0;
    for (let j = 0; j < n; j++) {
      if (Number.isNaN(A[i][j])) throw new Error(`simplex: A[${i}][${j}] is NaN`);
      s = Math.max(s, Math.abs(A[i][j]));
    }
    if (!(s > 0) || !Number.isFinite(s)) s = 1;
    for (let j = 0; j < n; j++) row[j] = A[i][j] / s;
    row[n + i] = 1;
    row[rhs] = b[i] / s;
    if (Number.isFinite(row[rhs])) rhsScale = Math.max(rhsScale, row[rhs]);
    T.push(row);
  }
  const obj = new Float64Array(width);
  for (let j = 0; j < n; j++) obj[j] = -c[j] / cScale;
  T.push(obj);

  const basis: number[] = [];
  for (let i = 0; i < m; i++) basis.push(n + i);

  const readBasis = (status: SimplexStatus): SimplexSolution => {
    const primal = new Array<number>(n).fill(0);
    for (let i = 0; i < m; i++) {
      if (basis[i] < n) primal[basis[i]] = Math.max(0, T[i][rhs]);
    }
    return { objective: obj[rhs] * cScale, primal, status };
  };

  // A well-scaled solve takes O(m + n) pivots, so reaching this means a defect, not a limit to raise.
  const maxIters = 200 * (m + n) + 1000;
  // Non-improving pivots in a row before Bland's rule takes over.
  const degenLimit = 2 * (m + n) + 100;
  let degenStreak = 0;
  let bland = false;
  let lastObjective = 0;

  for (let iter = 0; iter < maxIters; iter++) {
    const enter = enteringColumn(obj, n + m, bland);
    if (enter === -1) return readBasis('optimal');
    const leave = leavingRow(T, basis, enter, rhs);
    if (leave === -1) return readBasis('stalled');

    const leaveRow = T[leave];
    const pivot = leaveRow[enter];
    for (let j = 0; j < width; j++) leaveRow[j] /= pivot;
    leaveRow[enter] = 1;
    // Dividing by a small pivot is where the rhs grows.
    if (Number.isFinite(leaveRow[rhs])) rhsScale = Math.max(rhsScale, Math.abs(leaveRow[rhs]));
    const noise = FEAS_REL * rhsScale;
    for (let i = 0; i <= m; i++) {
      if (i === leave) continue;
      const row = T[i];
      const factor = row[enter];
      if (factor === 0) continue;
      for (let j = 0; j < width; j++) row[j] -= factor * leaveRow[j];
      row[enter] = 0;
      if (i < m && row[rhs] < 0) {
        if (row[rhs] < -noise) {
          throw new Error(`simplex: basis lost feasibility (rhs=${row[rhs].toExponential(3)})`);
        }
        row[rhs] = 0;
      }
    }
    basis[leave] = enter;

    if (!bland) {
      const objective = obj[rhs];
      if (objective > lastObjective + IMPROVE_REL * Math.max(1, Math.abs(lastObjective))) {
        degenStreak = 0;
        lastObjective = objective;
      } else if (++degenStreak >= degenLimit) {
        bland = true;
      }
    }
  }
  throw new Error(
    `simplex: iteration cap exceeded (m=${m} n=${n} bland=${bland} obj=${(obj[rhs] * cScale).toExponential(6)})`
  );
}
