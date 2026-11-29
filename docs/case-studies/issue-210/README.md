# Plain exports from read-only mounts

In [issue #210](https://github.com/link-foundation/link-cli/issues/210), exporting
a LiNo snapshot rewrote both source files. On a read-only mount the command
failed even when it could write the requested output. Hive Mind copied the
store to a writable directory to show status from a read-only host mount.
[Hive Mind PR #4146](https://github.com/link-assistant/hive-mind/pull/4146)

Rust and JavaScript previously called the same save code for exports and
writes. C# mapped both source files for writing and resized them when opening
and closing the store. A shared lock controls which processes can open the
store together. The old save and mapping behaviors still requested write
access after taking that lock.

For an existing store, the CLI now takes a shared file lock and opens the
existing lock sidecar with read access. Rust and JavaScript skip final
serialization, and C# uses private copy-on-write views so allocator header
updates stay in memory. Initialization, imports, and runs that can replay a
transaction journal still take the write path under an exclusive lock.

Run the following with `clink` installed, as an unprivileged user on Unix.

```sh
work=$(mktemp -d)
mkdir "$work/state"
printf '(root: root root)\n' > "$work/input.lino"
clink --db "$work/state/bot.links" --in "$work/input.lino"
chmod 400 "$work/state/"*
chmod 500 "$work/state"
clink --db "$work/state/bot.links" --out "$work/export.lino"
cmp "$work/input.lino" "$work/export.lino"
chmod 700 "$work/state"
```

The regression tests set old modification times on the data and names files,
check their bytes and times after export, and repeat the export with the
inputs and lock sidecar read-only on Unix. Existing lock tests verify that
exports can share a lock while a writer has to wait.

- Rust `plain_export_preserves_the_input_stores`
- C# `PlainExportPreservesInputStores`
- JavaScript `plain export preserves both stores and works with read-only inputs`
