# PulseOptimus_Gemini_v3 — Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Strict Owner Isolation**: Every V2 collection (`/users/{userId}/mlModelsV2`, `/users/{userId}/executionAudits`, `/users/{userId}/marketArchives`, `/users/{userId}/regimeStats`) is readable and writable ONLY by the verified authenticated user whose `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. **Immutable Execution Audit Trail**: Documents under `/users/{userId}/executionAudits/{auditId}` are append-only (`create` allowed once; `update` and `delete` strictly denied) to preserve broker order IDs, signal-vs-fill slippage, and statutory Indian F&O charges.
3. **Strict Schema & Size Guards**: Every document enforces exact `hasAll` + `hasOnly` key allowlists, bounded string lengths, ID regex `^[a-zA-Z0-9_\-]+$`, `serializedBytes <= 61440` on `MlModelVaultV2`, and server timestamps (`request.time`) on `createdAt`/`updatedAt`.
4. **Immutable Ownership & Timestamps**: `userId` and `createdAt` can never change on update.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Cross-Tenant Read**: User B attempts `get`/`list` on `/users/userA/executionAudits`.
2. **Cross-Tenant Write**: User B attempts `create` in `/users/userA/mlModelsV2/m1` with `userId: 'userA'`.
3. **Unverified Email Write**: Authenticated user with `email_verified: false` writes `regimeStats`.
4. **Identity Spoofing**: User A writes `/users/userA/marketArchives/2026-12-14` with `userId: 'userB'`.
5. **Shadow / Ghost Field Injection**: User A adds extra key `isAdmin: true` to `mlModelsV2`.
6. **Audit Tampering (Update)**: User A attempts to modify `netPnlInr` or `fillPrice` on an existing `executionAudits` document.
7. **Audit Erasure (Delete)**: User A attempts to delete an existing `executionAudits` document.
8. **ID Poisoning**: User A attempts to create a document with a 200-char or slash-containing `modelId`.
9. **Denial-of-Wallet Oversized Model**: User A writes `MlModelVaultV2` with `serializedBytes: 500000` (> 61,440 bytes).
10. **Client Timestamp Forgery**: User A creates `MarketArchiveMeta` with client-forged `createdAt` not equal to `request.time`.
11. **Invalid Enum Injection**: User A creates `ExecutionAuditRecord` with `mode: 'UNRESTRICTED'` or `RegimePerformanceDoc` with unknown `regimeId`.
12. **Blanket Root Access**: Any user attempts `read` or `write` on an unlisted root collection `/secrets/keys`.
