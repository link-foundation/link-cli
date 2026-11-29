#!/usr/bin/env bash
# Run from the repository root with CLINK_RUST and CLINK_CSHARP_DLL set.
set -euo pipefail
: "${CLINK_RUST:?Set CLINK_RUST to the Rust clink executable}"
: "${CLINK_CSHARP_DLL:?Set CLINK_CSHARP_DLL to the C# clink.dll}"
store_dir=$(mktemp -d)
trap 'rm -rf "$store_dir"' EXIT
rust_db="$store_dir/rust.links"
cs_db="$store_dir/csharp.links"
"$CLINK_RUST" --db "$rust_db" --transactions --in examples/migrations/bootstrap.lino
dotnet "$CLINK_CSHARP_DLL" --db "$cs_db" --transactions --in examples/migrations/bootstrap.lino
for db in "$rust_db" "$cs_db"; do
  cp examples/migrations/state.links.migrations.json "$db.migrations.json"
done

"$CLINK_RUST" --db "$rust_db" --migrate up --migration-target 01-rename-task
node js/server/bin/clink.js --db "$rust_db" --migration-mode auto-up --out "$store_dir/rust-up.lino"
dotnet "$CLINK_CSHARP_DLL" --db "$cs_db" --migration-mode auto-up --out "$store_dir/csharp-up.lino"
diff -u "$store_dir/rust-up.lino" "$store_dir/csharp-up.lino"
grep -Fx '(backfill: value key)' "$store_dir/rust-up.lino"

"$CLINK_RUST" --db "$rust_db" '(() ((later: job job)))'
node js/server/bin/clink.js --db "$rust_db" --migrate down --migration-target base
"$CLINK_RUST" --db "$rust_db" --migration-target base --after > "$store_dir/rust-down.lino"

dotnet "$CLINK_CSHARP_DLL" --db "$cs_db" '(() ((later: job job)))'
dotnet "$CLINK_CSHARP_DLL" --db "$cs_db" --migrate down --migration-target base
dotnet "$CLINK_CSHARP_DLL" --db "$cs_db" --migration-target base --after > "$store_dir/csharp-down.lino"
diff -u "$store_dir/rust-down.lino" "$store_dir/csharp-down.lino"
grep -Fx '(task: key value)' "$store_dir/rust-down.lino"
grep -Fx '(later: task task)' "$store_dir/rust-down.lino"
