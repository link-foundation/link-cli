---
'Foundation.Data.Doublets.Cli': minor
---

Lock side stores during initialization and import. Report torn journal repairs with `--trace` and tolerate failed diagnostic writes. Refuse overlapping journals, unrecognized or partially named legacy stores and interior NUL bytes. Validate interrupted journal imports before cleanup. Add `ForkAndMergeAsync` for one-shot edits.
