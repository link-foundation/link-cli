---
'Foundation.Data.Doublets.Cli': patch
---

Commit compound LiNo requests as one transaction before replying on transaction-enabled servers. Failed requests roll back links and names together.
