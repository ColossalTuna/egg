# Plan fixtures

- `ascension-plan.json`: an ascension planner plan, with only the fields that `lib/mission-optimizer/plan/read.ts` reads.
- `solved-visits.json`: the answers for its two Humility visits, as `projectSolvedVisit`
  (`lib/mission-optimizer/plan/write.ts`) hands them to the planner.

The explorer and the ascension planner are tested against the same two files: `tests/unit/plan-visits.spec.ts` here, and
`humilityMissions.spec.ts`, `humilityOptimizer.spec.ts` and `humilityOptimizerEngine.spec.ts` in
`wasmegg/ascension-planner/src/lib`. The files are written by hand, so update both when the format changes.
