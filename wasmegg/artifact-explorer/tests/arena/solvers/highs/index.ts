// The shipped planner as an arena candidate. It only wraps `lib/mission-optimizer/solver/`, whose method is in SPEC.md
// there, and it is the only candidate allowed to import it. The wasm module is awaited on import because a `Planner` is
// synchronous.

import { loadHighs } from 'lib/mission-optimizer/solver/highs';
import { DEFAULT_TUNING, solveWith } from 'lib/mission-optimizer/solver/solve';
import type { ArenaSolver, PlanProblem, PlanResult } from '../../contract';

const solve = await loadHighs();

export const highs: ArenaSolver = {
  id: 'highs',
  description: 'MILP over slots and crafts, outer-approximated objective, solved by HiGHS (WebAssembly)',
  plan: (problem: PlanProblem): PlanResult => solveWith(problem, solve, DEFAULT_TUNING, { report: true }),
  // SPEC.md section 9.
  sleepAware: true,
  // Sections 11 and 12.
  windowAware: true,
  // Section 13.
  windowWithSleepAware: true,
  // Section 18.
  padAware: true,
};
