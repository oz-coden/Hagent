# @hargeness/storage-sqlite

`openStore({path, owner, namespace, monthlyTokens, runTokens})` opens a single-writer SQLite database in a private local directory (0700). Use a dedicated file per workspace. The namespace scopes result access to a baseline and policy. Budget totals span namespaces in the file.

The database contains sensitive answers, patches, tool results and usage evidence. Protect the directory and backups. Reopening marks interrupted work for inspection without replay. Only resolve an unknown operation with independent evidence through a trusted host.

Keep all access to an open database within SQLite. On POSIX systems closing an unrelated descriptor for the same database file can release the process's locks. Stop the host before copying the file.

## Settlement and recovery

Recording `settling` closes the run to new operation starts and reservations. The writer stores a terminal event and its result in one transaction. On a missing acknowledgement it checks the owner, namespace, intent, run and event sequence on the exclusive connection. A matching commit wins. Otherwise the writer attempts a pending record at the same sequence.

If a fallback cannot be persisted, the open store keeps a local guard for the run. Reads report `pending / archive` and withhold the answer and patch. That guard lasts only for this connection. Reopening uses durable records alone. An unfinished settlement becomes pending without replay. If even the settlement marker was lost, ordinary interruption recovery applies and the exact reason may be unavailable.
