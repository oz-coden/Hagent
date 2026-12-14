# @hargeness/storage-sqlite

`openStore({path, owner, namespace, monthlyTokens, runTokens})` opens a single-writer SQLite database in a private local directory (0700). Use a dedicated file per workspace. The namespace scopes result access to a baseline and policy. Budget totals span namespaces in the file.

The database contains sensitive answers, patches, tool results and usage evidence. Protect the directory and backups. Reopening marks interrupted work for inspection without replay. Only resolve an unknown operation with independent evidence through a trusted host.

Keep all access to an open database within SQLite. On POSIX systems closing an unrelated descriptor for the same database file can release the process's locks. Stop the host before copying the file.

## Settlement and recovery

Recording `settling` closes the run to new operation starts and reservations. The writer stores a terminal event and its result in one transaction. On a missing acknowledgement it checks the owner, namespace, intent, run and event sequence on the exclusive connection. A matching commit wins. Otherwise the writer attempts a pending record at the same sequence.

If a fallback cannot be persisted, the open store keeps a local guard for the run. Reads report `pending / archive` and withhold the answer and patch. That guard lasts only for this connection. Reopening uses durable records alone. An unfinished settlement becomes pending without replay. If even the settlement marker was lost, ordinary interruption recovery applies and the exact reason may be unavailable.

## Project sessions

`openStore` also returns a `ProjectStore`. Use `forTurn` as the admission hook to insert the prompt and Run atomically. Read threads, turns and unresolved operations under the same owner. Optional `prices` sets monthly and per-run limits in integer micro-USD and per-route rates per thousand tokens. `spending` reports estimated usage and holds. Unknown charges keep their reservation. These are local estimates and do not enforce a supplier-side billing cap.

The same store exposes ledger.report, ledger.reconcile and ledger.adjust. Set prices.rates[].settlement to "reported" for routes that need a generation ID and reported USD charge. A submitted attempt with missing evidence stays pending. Configure services for external.take and external.finish. Inspect service reservations with services.report and services.pending. Resolve a pending ticket only from independent evidence.

When submission crosses a UTC month, the writer rechecks the new monetary budget before marking the attempt submitted. Token usage stays in the reservation month. Inspect `usageState` and `moneyState` separately. Reconciliation fills gaps for a recorded generation and rejects conflicts. A monetary adjustment preserves outstanding token holds and remains authoritative after late usage arrives. Matching receipts link to one settled attempt per service and generation.

Pass the tool's minimum billable units to `external.take(service, context, minimumUnits)`. The store reserves the greater of this floor and the configured unit estimate. Report actual units, including zero, or null for missing usage.

Use memory.add, search, update and remove with authenticated identities. Only grant sharedWriter and publicOrigin through trusted host callbacks. Treat notes and backups as sensitive. See the [service guide](https://github.com/oz-coden/Hargeness/blob/main/docs/services.md) for disclosure, deletion and recovery rules.
