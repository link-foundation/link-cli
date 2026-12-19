# One database file, three `clink`s

`matrix.mjs` checks that a `--db` file written by one implementation (Rust, C# or JavaScript) opens in the other two
(issue #216). It runs all six writer/reader pairs, once for a plain database and once for an S3 catalog (`--s3`):

1. the writer creates links, a name and a freed address;
2. the reader prints the database, and the output must match what the writer printed;
3. the reader writes to it (which takes the freed address), the writer reads that back and writes again, and the reader
   reads the result.

```sh
cargo build --release --manifest-path rust/Cargo.toml --bin clink
dotnet build csharp/Foundation.Data.Doublets.Cli/Foundation.Data.Doublets.Cli.csproj -c Release
CLINK_RUST=rust/target/release/clink \
CLINK_CSHARP="dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll" \
  node examples/binary-compat/matrix.mjs            # both kinds
node examples/binary-compat/matrix.mjs --plain     # only the plain database
node examples/binary-compat/matrix.mjs --s3 --json results.json
```

`CLINK_JS` defaults to `node js/server/bin/clink.js`. The script prints a Markdown table with one row per pair:

| column | meaning |
|---|---|
| reads correctly | every read matched what was written |
| same links and free list as reader alone | the links, the allocator end and the freed addresses match a run in which the reader did every step |
| same bytes as reader alone | the files are identical; they can differ when the two runs keep different formats, or because the shape of the index trees depends on the order the links were written in |
| formats (run/alone) | `text` or `binary` for each of the two runs |

It exits 1 when any read failed or any pair left other links or another free list. The bytes column is informative
only; [docs/DATABASE-FILES.md](../../docs/DATABASE-FILES.md) explains why. The `binary-compat` job of
`.github/workflows/js-server.yml` runs the script on every change to the three implementations.

`dump-doublets.mjs FILE [--u64]` prints the header and every record of a binary (`UnitedMemoryLinks`) file, which helps
when two files differ:

```sh
node examples/binary-compat/dump-doublets.mjs db.links
```

## Concurrent transactional writers

With the same release builds and Node.js 26+, run

```sh
CLINK_RUST=rust/target/release/clink \
CLINK_CSHARP="dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll" \
  node examples/binary-compat/mixed-writers.mjs
```

This starts one writer per implementation on a shared temporary database.
Every writer uses synchronous transactions and the default OS lock. Every
implementation must then recover all three names. The journal must contain
exactly three distinct decisions. On Linux the example also redirects both
trace streams to `/dev/full` during branch creation. Each CLI must still
save the tag and release its locks for an immediate read. The `binary-compat`
job runs these checks after the sequential matrix.
See [sharing and recovery](../../docs/RESILIENCE.md).
