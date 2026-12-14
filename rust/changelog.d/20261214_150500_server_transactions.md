---
bump: patch
---

Rust links servers now commit compound LiNo requests in one transaction before replying or notifying subscribers. A rejected write rolls back the request's links and names.
