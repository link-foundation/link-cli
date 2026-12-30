# DeepClient against clink (issue #153)

`run.sh` serves a database holding a fresh Deep install
([`docs/protocol/graphql/deep-fresh.json.gz`](../../docs/protocol/graphql)) and
runs the real `DeepClient` of `@deep-foundation/deeplinks` against it: it logs
in as a guest, selects, inserts, updates a value, receives a subscription
update and deletes links. It ends with `E2E OK`.

The script installs the client in a temporary directory before starting
the server. Install errors go to stderr. Set `CI_VERBOSE=true` locally or
as an Actions variable to include npm's request diagnostics.

```sh
cargo build --release --manifest-path rust/Cargo.toml
examples/deep-client/run.sh rust/target/release/clink

dotnet build -c Release csharp/Foundation.Data.Doublets.Cli
examples/deep-client/run.sh csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink
```

See [docs/GRAPHQL.md](../../docs/GRAPHQL.md).
