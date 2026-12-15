# One transaction per C# LiNo request

[Issue #225](https://github.com/link-foundation/link-cli/issues/225) creates two named points with one request.

```lino
(() ((probe-one: probe-one probe-one) (probe-two: probe-two probe-two)))
```

The direct command ran the query inside a batch. The server held the store
lock, but the transaction decorator saw no current transaction and committed
each write independently. A lock serialized clients without grouping the six
journal transitions. Killing the server after a successful reply alone could
miss the problem because all six commits had already finished.

## Evidence

Run the issue's loopback reproduction with a fresh database for each mode.
Count distinct values in column four of `clink --db FILE --log`.

| Path | Transition rows | IDs before | IDs after |
| --- | ---: | ---: | ---: |
| Direct command | 6 | 1 | 1 |
| Server | 6 | 6 | 1 |

After the change, immediately killing the server after the successful reply
and reopening with `--commit-mode sync --links` returned both named points.

`ServerTransactionTests` also throws after writing the second name. Before the
fix, both codecs left the first point visible. The session now checks the
error document returned by query execution and disposes the transaction
inside the lock. The test compares the original listing and name map, checks
that a subscriber received no rolled-back changes, retries on the same
connection and verifies the commit marker. A subsequent read leaves the
journal unchanged.

The CLI uses the same durable undo image as a local batch. This snapshots
the existing rows and names on the first write, so its cost grows with store
size. A storage error during commit can still leave an uncertain decision.
The existing transaction owner handles that case and the server reports the
error to the client.
