# Protected delivery and pre-signed permits

Use the protected delivery helpers in `@typehelm/cli/execution` when an approved transaction must travel through one relay. The general coordinator's retry policy stays unchanged.

## Deliver once

Call `executeProtectedTransaction(options, relay, approve)`. The application chooses a stable, credential-free channel name and maps it to a trusted service. Keep this mapping consistent across workers. The coordinator binds the channel before wallet review. The RPC still receives unsigned simulations and serves history. Choose that endpoint with the sensitivity of the order in mind.

The adapter allows one handoff per live attempt, even if the general RPC settings would normally allow retries. The original relay receives the signed packet through `send(query, packet, signal)`. Its independent `lookup(query, signal)` method must work from the channel, operation ID, execution ID and signature, including when the acknowledgement was lost. Both methods return a receipt with those fields, a short opaque receipt ID and an accepted, pending or rejected status. Return null for a missing lookup. Honor the abort signal and keep credentials and request bodies out of errors.

The result separates the original acknowledgement, the relay lookup and the verified transaction status. A relay acknowledgement alone cannot settle a payment. A verified landing can complete even if both relay calls fail. Conflicting receipt data produces a dispute. Missing chain evidence keeps the operation pending. Never switch to a public sender to resolve uncertainty.

Save the execution ID during review. After a possible send, call `reconcileProtectedTransaction(options, relay, executionId)`. This path cannot sign or resend. If a live wallet stopped before submission, pass the original ID as the fourth argument to `executeProtectedTransaction` only when the user wants a fresh review.

## Authorize a later handoff

The host application owns the permit store. Review its access controls, revocation, retention, backups and logging independently before use. Anyone who gets a valid signed packet may be able to submit it directly. The program must enforce the economic deadline, beneficiary and replay rules on chain.

1. Supply a trusted clock that returns Unix seconds as a bigint. Call `authorizeProtectedTransaction(options, relay, window, approve, custody, now)`. Show the operation's scope, subject, nonce and validity window alongside the exact [transaction review](execution-wallets.md). The signer can approve before the window opens.
2. The SDK verifies all signatures and calls `custody.save(reference, wire, signal)`. Save the exact base64 packet and descriptor together in restricted storage. The SDK then conditionally replaces the operation's transaction context with a digest covering the original context, execution identity, channel, message, signed packet, lifetime, fee and window. The existing journal and exports contain no signed packet. Keep the returned descriptor with the trusted application record.
3. At delivery, call `executeAuthorizedTransaction(options, relay, reference, { store: custody, now })`. The coordinator checks the original scope and repeats simulation with the original blockhash. It checks the exact message, fee, window and block height before requesting the packet. The start time is inclusive and the expiry is exclusive.
4. Implement `custody.take(reference, signal)` as an atomic, single-use operation. Independently check that the stored descriptor matches, the requester is authorized and the permit remains valid. Deny a missing, revoked or consumed permit by returning null. The SDK checks packet bytes and signatures again. It checks the deadline at handoff. The relay must enforce its own validity checks on receipt.
5. After a possible send, reconcile using the descriptor as the third argument to `reconcileProtectedTransaction`. Observation works after expiry and requires no permit access. Use the same trusted options and original channel.

The store and journal have separate commits. If saving succeeded but registration failed, quarantine the orphaned packet. If a worker stopped after consuming a permit, keep it consumed. Check the journal and independent chain evidence before taking another action. A missing response never authorizes a replacement packet. For multiple workers, keep [execution ownership](production-execution.md#worker-ownership-in-p35) through the last observation.

## Qualification

Run `pnpm test:execution-protected`. The tests use local signatures, simulated relay and RPC responses, an in-memory permit fixture and SQLite ownership changes. They check recovery after lost acknowledgements, signature and scope mismatches, expiry, interrupted registration and redacted exports. A production relay and application custody service still need their own qualification.
