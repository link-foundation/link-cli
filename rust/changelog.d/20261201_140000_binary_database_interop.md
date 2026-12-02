---
bump: minor
---

`--db` now opens the binary database file the C# `clink` writes (a `UnitedMemoryLinks<uint>` store) as well as the text rows (issue #216). The links and the free list are read from the file, and a database that was binary is written back as the same binary store, so the C# `clink` keeps opening it after the Rust or JavaScript `clink` changed it. A binary database that holds names stays text, because the binary store has no place for them. A broken binary file reports `Invalid binary database: PATH`. `examples/binary-compat/matrix.mjs` opens a plain and an S3 `--db` written by each `clink` with each other `clink`, in all six directions.
