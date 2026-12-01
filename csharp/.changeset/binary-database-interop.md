---
'Foundation.Data.Doublets.Cli': minor
---

`--db` now opens the text database the Rust and JavaScript `clink` write (issue #216). A command that only reads builds the same `UnitedMemoryLinks` store in memory and leaves the file as it is. A write converts the file in place to the store the Rust and JavaScript `clink` would write for the same links and free list, so all three keep opening it. That goes for the data file and the names file. A text database that holds names inline is refused with an `InvalidDataException`, because the binary store has no place for them.
