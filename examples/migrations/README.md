# Rename and backfill a links network

Run from the repository root with a migration-aware `clink` on your path.

```sh
dir=$(mktemp -d)
db="$dir/state.links"
clink --db "$db" --transactions --in examples/migrations/bootstrap.lino
cp examples/migrations/state.links.migrations.json "$db.migrations.json"

clink --db "$db" --migrate list
clink --db "$db" --migrate plan
clink --db "$db" --migration-mode auto-up --out "$dir/state.lino"
clink --db "$db" '(() ((later: job job)))'
clink --db "$db" --migrate down --migration-target base
clink --db "$db" --migration-target base --after
```

The final output contains `(task: key value)` and `(later: task task)`.
The backfill has been removed and the later write still points to the same
link after its original name is restored.

See the [migration guide](../../docs/MIGRATIONS.md) for manifest and retention
details.
