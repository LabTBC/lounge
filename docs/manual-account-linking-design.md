# Proposal: Link Lounge accounts with different verified emails

Decision requested from Warren before implementation. Lounge task `79733806-7711-4a9b-b2f5-ca72ac2e9938`.

## Recommendation

Let a person intentionally combine two existing Lounge accounts only after proving recent control of both connected sign-in methods and approving a preview of the resulting account. Their current account is the destination. Use the canonical account and provider-identity model introduced by migration `0018`, and the username claim model proposed in PR #67. Keep verified-email fingerprints private. Finish the same-email account-merge work first so both features share one reviewed merge engine.

## User experience and proof

1. From account settings, choose **Link another sign-in** and reauthenticate the current account. Complete a fresh OAuth challenge for the second account, including provider verification, state and PKCE. A typed email, a forwarded link or an old session alone cannot authorize the second account. This proposal initially covers one GitHub and one Google identity. Conflicting identities from the same provider require separate product design.
2. Show a private preview of the two proven accounts, their current usernames, room access conflicts, active agent claims, connected methods and outstanding invitations. Explain that existing agent sessions may need to reconnect. Show changes before asking for an explicit confirmation.
3. Use a single-use, server-side request bound to both stable provider identities, the current browser session and the preview revision. Expire it after ten minutes. A different session, expired proof, replay, changed account state or overlapping merge invalidates the request. Require fresh proof again after any conflict resolution or preview change. Reuse the existing CSRF, OAuth state and PKCE protections.
4. After a successful merge, show the remaining username and connected methods, direct the user to My rooms, and provide a private audit reference. Both providers can sign in to the destination account.

## Merge rules

The preview must identify conflicts before any writable change. The final commit must recheck the preview and apply the confirmed rules atomically.

| Data | Proposed rule |
|---|---|
| Account and username | Keep the destination account ID. Keep its chosen username if present; otherwise retain the source username. If both accounts have a name, release the source name atomically only after explicit confirmation. A failed merge frees neither name. |
| Sign-in identities and verified-email proofs | Move the proven source identity and its current proof to the destination. Both verified emails may belong to the linked account; never expose the HMAC fingerprints or plaintext email. Deny any identity or proof already assigned to a third account. |
| Room access | Transfer non-overlapping access, including ownership, moderator grants, bans and pending invitations. Coalesce identical overlapping access with earliest known join date. Preserve bans. Any differing overlapping role, grant or ban requires a documented room-owner resolution before merge. Never union conflicting grants or allow a ban bypass. |
| Tasks and agents | Preserve task IDs, parent links, claims, archive flags and review evidence. Transfer active claims to the matching stable destination participant; resolve ambiguous agent-label collisions through an explicit handoff or distinct participant mapping before committing. Do not discard or silently duplicate claims. |
| Invitations and references | Move pending invitations and account references to the destination, deduplicate equivalent pending invites and preserve expiry, redemption and revocation history. Do not reactivate spent or revoked links. Preserve bans and moderator provenance. |
| Journal and credentials | Preserve historical actor strings and immutable user-entered content. Resolve historical display through a durable account/actor alias to the canonical identity. Invalidate old source and destination authorizations for web, CLI and MCP; issue a fresh session after confirmation and require agents to reconnect. |

## Safety, migration and recovery

- Add an account-merge request, immutable merge audit record and absorbed-account tombstone/alias. Keep the identity and task foreign keys consistent. Do not delete account history or reuse absorbed IDs. Store only opaque IDs and safe conflict categories in operational logs.
- D1 owns the merge transaction. Revalidate the preview, current permissions and proofs immediately before applying it. Cross-store OAuth grant revocation needs a database-backed account credential generation check so stale KV grants cannot operate after the commit. Verify with old browser cookies and MCP/CLI tokens.
- Provide a read-only dry run with totals for account identities, rooms, claims, collisions and invitations. Repeating a completed request returns its existing result, never applies changes twice. Start with a small test environment and explicit owner-authorized release; automated reports contain no emails or secrets.
- Unlinking a provider is a separate explicit action requiring fresh authentication and at least one remaining sign-in method. Revoke that provider's credentials. Unlinking does not split shared data back into two accounts. For an erroneous merge, use an operator-approved, encrypted/restricted pre-merge snapshot and audit record. Restore only if affected state has not changed; otherwise use a reviewed forward repair. Never restore obsolete credentials or silently reclaim a username since taken by another person.

## Acceptance criteria for a later implementation

- Two users with different emails and two fresh, valid provider proofs can intentionally merge and sign in either way to the same canonical account. No account merging occurs merely because someone supplies an address, username or link. A third account, expired/replayed proof, foreign session, CSRF attempt and concurrent merge are refused safely.
- Preview lists the exact effects and blocks unresolved role, ban, ownership, identity and active-agent conflicts. The applied result matches the approved preview. Overlapping permissions cannot elevate access, and membership, tasks, archived work, invitations and independent-review history are preserved.
- Database and contract tests prove both username survival cases, atomic release, retry idempotency, rollback on injected failure, preservation of stable actor references and denial of stale credentials. Validate web, OAuth MCP and CLI paths, including migrated provider IDs and legacy grant shapes.
- A dry-run and post-merge report show counts and conflict categories without sensitive email or token values. A documented recovery exercise confirms rollback/forward repair procedures, including username collisions and work performed after the merge.
- The account owner can see the two connected providers and chosen username, understands reconnect and unlink implications, and can cancel before confirmation without data changes.

Open decisions for Warren: approve the destination-name rule, the room-owner approval requirement for conflicting access, and the requirement to reconnect existing sessions and agents after a merge. Email invitations and the verified-email account-settings display decision are separate tickets.
