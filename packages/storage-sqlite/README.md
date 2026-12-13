# @hargeness/storage-sqlite

`openStore({path, owner, namespace, monthlyTokens, runTokens})` opens a single-writer SQLite database in a private local directory (0700). Use a dedicated file per workspace. The namespace scopes result access to a baseline and policy. Budget totals span namespaces in the file.

The database contains sensitive answers, patches, tool results and usage evidence. Protect the directory and backups. Reopening marks interrupted work for inspection without replay. Only resolve an unknown operation with independent evidence through a trusted host.

Keep all access to an open database within SQLite. On POSIX systems closing an unrelated descriptor for the same database file can release the process's locks. Stop the host before copying the file. A result interrupted during settlement is marked pending on recovery.
