# @hargeness/service-runtime

Use `developmentAgent(store, definition, workspace)` to connect a host-owned store, authorized tools and a single active development run. Pass a fresh intent and authenticated identity with each request. Wait for `handle.admitted` before acknowledging a new submission. The result includes the outcome of archiving the response and patch. Close the agent before closing its workspace and store.

The service calls the original record sink's `append` and optional `usage` methods with their receiver intact. It supplies the terminal handler itself. History summaries include acceptance time, error code, patch availability and operation counts. Check command exit codes separately.

## Store contract

`archive(owner, result, patch, event, signal)` receives the intent on the owner. Commit the event, status, answer or error code and patch in a single conditional transaction. Respect cancellation before entry. A successful run with no changes has an empty patch.

Implement `reconcile(event, result, owner)` on the same writer. After a failed or timed-out attempt, synchronously confirm the exact committed result or close the run to later writes and expose `pending / archive`. All readers, including `lookup`, `recent` and `patch`, must observe that decision. A delayed acknowledgement must never create a second terminal record. A remote writer needs a local decision mechanism with equivalent guarantees before it can implement this contract.

## Service contracts

The root exports the Ledger, Memory and ServiceLedger types and their configuration and report types. Hosts can implement each port independently. Pass a Store with an External port to developmentAgent when registering external tools. Authorize each tool and supply trusted identity and budget group values. Administrative functions belong in the host.
