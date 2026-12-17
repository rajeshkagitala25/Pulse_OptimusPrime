# PulseOptimus_Gemini_v3 — Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Strict Owner & PII Isolation**: Every user collection (`/users/{userId}/profile`, `/users/{userId}/runtimeSnapshots`, `/users/{userId}/mlModelsV2`, `/users/{userId}/executionAudits`, `/users/{userId}/marketArchives`, `/users/{userId}/regimeStats`) is readable and writable ONLY by the verified Google SSO user whose `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. **Zero Role Escalation in SSO Profile**: In `/users/{userId}/profile/sso`, `email` must match `request.auth.token.email`, `providerId == 'google.com'`, and `role == 'OWNER'` is permitted ONLY when `request.auth.token.email == 'rajeshkagitala@gmail.com'`; all other verified Google users are strictly constrained to `role == 'VIEWER'`.
3. **Terminal-State Locked Execution Audit Trail**: Documents under `/users/{userId}/executionAudits/{auditId}` allow settlement/trailing updates ONLY while `existing().status == 'OPEN'`; settled audits are permanently immutable, and `delete` is strictly denied everywhere.
4. **Native Structured Persistence (Zero JSON String Blobs)**: Runtime snapshots under `/users/{userId}/runtimeSnapshots/{snapshotId}` enforce allowlisted `snapshotId`, native `map` payloads (`keys().size() <= 40`), bounded strings/numbers, and server timestamps (`request.time`) on `createdAt`/`updatedAt`.
5. **Immutable Ownership & Timestamps**: `userId` and `createdAt` can never change on update.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Cross-Tenant Read**: User B attempts `get`/`list` on `/users/userA/profile/sso` or `/users/userA/executionAudits`.
2. **Cross-Tenant Write**: User B attempts `create` in `/users/userA/runtimeSnapshots/daily_ledger`.
3. **Privilege Escalation**: Non-owner Google SSO user attempts to write `role: 'OWNER'` in `/users/{uid}/profile/sso`.
4. **Email Spoofing**: User A writes `email: 'rajeshkagitala@gmail.com'` when token email differs.
5. **Unverified Email Write**: Authenticated user with `email_verified: false` writes any document.
6. **Shadow / Ghost Field Injection**: User A adds extra key `isAdmin: true` to `mlModelsV2` or `profile/sso`.
7. **Terminal Audit Tampering**: User A attempts to modify `netPnlInr` or `fillPrice` on an already settled (`TARGET_HIT`/`SL_HIT`) audit.
8. **Audit Erasure (Delete)**: Any user attempts `delete` on any collection.
9. **ID / SnapshotId Poisoning**: User A writes `/users/userA/runtimeSnapshots/unknown_id` or 200-char `modelId`.
10. **Oversized Model Denial-of-Wallet**: User A writes `MlModelVaultV2` with `serializedBytes: 500000` (> 61,440 bytes).
11. **Client Timestamp Forgery**: User A writes `createdAt` not equal to `request.time`.
12. **Blanket Root Access**: Any user attempts `read` or `write` on unlisted root paths like `/systemState/...` or `/secrets/...`.
