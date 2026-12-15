/**
 * PulseOptimus_Gemini_v3 — Firestore Rules Security Test Matrix (Dirty Dozen Verifier).
 * Documents and validates the 12 adversarial payloads against the Eight Pillars ruleset.
 */

export interface DirtyDozenCase {
  id: number;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  actorUid: string | null;
  emailVerified: boolean;
  payload?: Record<string, unknown>;
  expectedOutcome: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_SECURITY_CASES: readonly DirtyDozenCase[] = [
  {
    id: 1,
    name: 'Cross-Tenant Execution Audit Read',
    operation: 'list',
    path: '/users/userA/executionAudits',
    actorUid: 'userB',
    emailVerified: true,
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Cross-Tenant Model Vault Write',
    operation: 'create',
    path: '/users/userA/mlModelsV2/model_1',
    actorUid: 'userB',
    emailVerified: true,
    payload: { userId: 'userA', modelId: 'model_1', version: 10 },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Unverified Email Write Rejection',
    operation: 'create',
    path: '/users/userA/regimeStats/OPENING_DRIVE',
    actorUid: 'userA',
    emailVerified: false,
    payload: { userId: 'userA', regimeId: 'OPENING_DRIVE' },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Identity Spoofing in Payload',
    operation: 'create',
    path: '/users/userA/marketArchives/2026-12-14',
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userB', dateIst: '2026-12-14' },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Shadow Ghost Field Injection',
    operation: 'create',
    path: '/users/userA/mlModelsV2/model_1',
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userA', modelId: 'model_1', isAdmin: true },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Immutable Execution Audit Tampering',
    operation: 'update',
    path: '/users/userA/executionAudits/AUD-1',
    actorUid: 'userA',
    emailVerified: true,
    payload: { netPnlInr: 999999 },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Immutable Execution Audit Deletion',
    operation: 'delete',
    path: '/users/userA/executionAudits/AUD-1',
    actorUid: 'userA',
    emailVerified: true,
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Document ID Poisoning (>128 chars)',
    operation: 'create',
    path: `/users/userA/mlModelsV2/${'a'.repeat(160)}`,
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userA' },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Denial-of-Wallet Oversized Model Vault (>60 KB)',
    operation: 'create',
    path: '/users/userA/mlModelsV2/model_huge',
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userA', modelId: 'model_huge', serializedBytes: 500000 },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Client-Forged Timestamp Injection',
    operation: 'create',
    path: '/users/userA/marketArchives/2026-12-14',
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userA', dateIst: '2026-12-14', createdAt: '1999-01-01T00:00:00Z' },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Invalid Enum Value Injection',
    operation: 'create',
    path: '/users/userA/executionAudits/AUD-BAD',
    actorUid: 'userA',
    emailVerified: true,
    payload: { userId: 'userA', auditId: 'AUD-BAD', mode: 'UNRESTRICTED' },
    expectedOutcome: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Unlisted Root Collection Default Deny',
    operation: 'get',
    path: '/secrets/brokerKeys',
    actorUid: 'userA',
    emailVerified: true,
    expectedOutcome: 'PERMISSION_DENIED',
  },
];
