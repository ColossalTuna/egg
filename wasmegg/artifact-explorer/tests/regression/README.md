# Regression specs

Each spec pins one defect that was found by trying to break the optimizer. The file name starts with the defect's id:
`sol-` for the solver, `sta-` for the store, the page and the worker client. Specs that cover several defects name them in
their headings. The specs assert the right behavior, so all of them pass.

Code comments and `lib/mission-optimizer/solver/SPEC.md` cite the ids, so keep the file names. The numbering has gaps: some
suspected defects could not be reproduced, some belonged to a removed feature, and some are held by a unit spec.
