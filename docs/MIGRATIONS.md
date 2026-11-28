# Versioned schema migrations

The Rust, C#, and JavaScript `clink` CLIs apply ordered LiNo transformations
to a local links network. Each migration records its ID, checksum, and the
link and name changes needed to reverse it.

## Write a manifest

Place a UTF-8 JSON array at `<db>.migrations.json` or set
`--migrations FILE` on each open. The array order is the execution order.

```json
[
  {
    "id": "01-rename-task",
    "up": "(((task: key value)) ((job: key value)))"
  },
  {
    "id": "02-backfill",
    "up": "(() ((backfill: value key)))"
  }
]
```

An ID starts with an ASCII letter or digit and can continue with ASCII
letters, digits, dots, underscores, or hyphens. `base` and `latest` are
reserved targets. Each entry requires one `up` LiNo query and can include a
`down` LiNo query. A supplied `checksum` must be the lowercase hexadecimal
SHA-256 of the UTF-8 `up` string, one zero byte, and the UTF-8 `down` string
or an empty string when omitted. Query whitespace is part of the checksum.

Append new migrations in order. Once applied, each ID, position, and checksum
is pinned even after a rollback. Redeploying an older manifest is supported
when its entries are a prefix of the recorded history. An older manifest can
reverse later entries using saved changes and authored down queries. Applying
those entries again requires their forward definitions.

## List, plan, and run

| Command | Result |
| --- | --- |
| `clink --db state.links --migrate list` | Print each entry as status, ID, and checksum separated by tabs. |
| `clink --db state.links --migrate plan` | Print the steps to the target as direction, ID, and checksum separated by tabs. |
| `clink --db state.links --migrate up` | Apply pending entries through the end of the supplied manifest by default. |
| `clink --db state.links --migrate down` | Reverse the last applied entry by default. |

Use `--migration-target ID` to end at that migration with it applied.
`--migration-target base` reverses all applied migrations.
`--migration-target latest` targets the end of the supplied manifest.
List and plan leave the links and migration history unchanged. Applying or
reversing to the current target leaves the store as it is.

Regular opens default to `--migration-mode manual`. A store with migrations
opens when its recorded version matches the target. To apply migrations before
querying, serving, or exporting, choose `--migration-mode auto-up` or
`--migration-mode auto-down`. Each mode moves only in its named direction.
These modes use the end of the supplied manifest unless you set a target.
Migrations run with local store authority before request permissions and
persistent triggers are installed.

Use the same open to export a LiNo mirror after the version check and any
required migration.

```sh
clink --db state.links --migration-mode auto-up --out state.lino
```

An application can include its schema marker as a link in its migration
queries so it appears in the export. After an interrupted export, repeat
the command to write the snapshot from the already migrated store.

## Rollback and recovery

A generated inverse restores the previous row and name for each changed
address. Creating, renaming, and updating links can be reversed when the
recorded effects are still present. Deleting or merging an existing address
requires an authored `down` query. Authored queries still run with conflict
checks. A down run fails if a changed link has been edited, if restoring an
old name or endpoint pair would affect another link, or if removing a link
would invalidate references. With an authored query, it also fails if the
query changes unrelated existing links.

The store holds an exclusive lock while applying a range. It commits all
steps, history, and rollback information together. An error anywhere in the
range leaves the links and applied versions as they were when the range began.
The existing write-ahead journal resolves interrupted transactions, and a
migration checkpoint survives ordinary transaction-history retention.

Keep the database, name storage, default transitions journal, and
`<db>.migrations.active` marker together when moving or backing up a store.
Use a current migration-aware CLI for all writers. Managed opens require the
store lock and the default transitions journal. Migration history belongs
to the physical store. Version-control tags still work. Branch switching and
checkout are unavailable on managed stores because they could restore data
at a different schema version independently of migration history.
