---
'Foundation.Data.Doublets.Cli': patch
---

Plain exports use private mappings that preserve the database and names files. They share an existing file lock and can read from a read-only mount.
