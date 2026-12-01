# One `--db` file for every clink

The three `clink` executables keep the same links in two file formats (issue #216):

- **Text rows.** The Rust and JavaScript `clink` write a new `--db` as text rows, `(index source target)`, after a
  `# unused: a b c` line. That line lists the freed addresses, most recently freed first
  ([text storage](TEXT-STORAGE.md)).
- **Binary store.** The C# `clink` writes a `UnitedMemoryLinks<uint>` file. Item 0 is the header: allocated, reserved,
  free, first free, source root, target root, last free and a reserved word. Item `i` is the link at address `i`:
  its source and target, then the left, right and size of its node in the source tree and in the target tree. Every
  field is a little-endian `u32`. The freed items form a circular list, entered at the header's first free item, which
  is the one handed out next.

The names sidecar `<stem>.names.links` uses the same format as its data file. Its binary store is built with external
references, as `NamesDatabase` opens it. An S3 catalog (`--serve ADDR --s3`) lives in the same two files, and its blob
folder (`<db>.objects`) holds plain files.

## Opening the other format

Each `clink` opens both formats:

| clink | opens text rows | opens a binary store | writes back |
|---|---|---|---|
| Rust (`rust/src/united_links_file.rs`) | yes | yes: reads the links and the free list | the format it opened. A binary database that gains inline names is written as text. |
| JavaScript (`js/server/src/united-links-file.js`) | yes | yes: reads the links and the free list | the format it opened. A binary database that gains inline names is written as text. |
| C# (`TextLinksFile.cs`) | yes: a read builds the store in memory and leaves the file unchanged. A write first converts the file in place. | yes | binary |

A file is binary when its first 64 bytes contain a NUL byte. Header words that are zero in every store below 2^24
links guarantee one, and text rows never contain NUL: control characters in names are written escaped in metadata
comments.

The three languages build a binary store from the same links and free list the same way:

1. Create every address up to the highest link.
2. Set the links in address order.
3. Free the addresses that no link occupies. First come the addresses the `# unused:` line does not record, lowest
   first. Then comes the line itself, from its end, so the address it lists first is handed out next.
4. Truncate the file to its allocated items, as the C# store leaves it when it closes.

So the same text gives byte-identical binary files in all three, and the next address each of them hands out is the
same. The C# CLI refuses a text database that holds names (inline or in `# link-cli:name:` metadata) with an
`InvalidDataException`, because the binary store has no place for them.

## What stays different

A binary file that the C# store grew one write at a time can differ in bytes from the file Rust or JavaScript rebuilds
for the same links. The links, the allocator end and the free list are the same. What differs is the shape of the
size-balanced index trees (the root words and every node's left, right and size), because that shape depends on the
order in which the links were written. Rust and JavaScript read only the links and the free list, and the C# store
searches whichever valid tree the file holds, so this does not change what any of them reads.

## Checking it

`examples/binary-compat/matrix.mjs` builds all six writer/reader pairs, once for a plain database and once for an S3
catalog. The writer creates links, a name and a freed address. The reader reads them, writes (taking the freed address),
and the writer reads that and writes again. For each pair the matrix reports whether every read matched, and whether
the links and free list (and separately the bytes) match the reader doing every step alone:

```sh
cargo build --release --manifest-path rust/Cargo.toml --bin clink
dotnet build csharp/Foundation.Data.Doublets.Cli/Foundation.Data.Doublets.Cli.csproj -c Release
CLINK_RUST=rust/target/release/clink \
CLINK_CSHARP="dotnet csharp/Foundation.Data.Doublets.Cli/bin/Release/net10.0/clink.dll" \
  node examples/binary-compat/matrix.mjs
```

The `binary-compat` job of `.github/workflows/js-server.yml` runs it on every change to the three implementations.
`examples/binary-compat/dump-doublets.mjs FILE` prints the header and the items of a binary store.
