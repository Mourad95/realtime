import { readFileSync } from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import type { Completion, ModelRequest } from '../src/anthropic';
import type { IdentityResult } from '../src/identity';
import type { ServiceDeps } from '../src/service';

/** Les doublures de `scoreEdit` : chaque dépendance en `vi.fn`, un tour qui rend `set_tempo` par défaut. */
const golden = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/context/golden.json'), 'utf8')) as { data: unknown }[];
/** Le contexte de partition de référence (`golden.json`), commun aux tours d'édition et d'analyse. */
export const SCORE_CONTEXT = golden[0]!.data;

export const NOW = new Date('2026-11-05T10:00:00Z');
export const usage = { input: 600, cacheRead: 2300, cacheWrite: 0, output: 150 };
export const USER: IdentityResult = { kind: 'user', identity: { userId: 'u1', plan: 'free', support: false, renewsAt: null } };
export const REQUEST_ID = '0b6b9f4e-8a3c-4c1d-9e2f-6a7b8c9d0e1f';
export const QUESTIONS_LEFT = { limit: 20, used: 3, renewsAt: '2026-12-01T00:00:00.000Z' };
export const QUOTA = { plan: 'free' as const, limit: 10, used: 3, renewsAt: '2026-12-01T00:00:00.000Z' };

export const body = (over: Record<string, unknown> = {}) => ({
  catalogVersion: '8b3343ec',
  partKinds: ['piano'],
  context: SCORE_CONTEXT,
  history: [],
  request: 'tempo 90',
  requestId: REQUEST_ID,
  ...over,
});

export function deps(over: Partial<ServiceDeps> & { calls?: Completion['calls'] } = {}) {
  const { calls = [{ name: 'set_tempo', input: { params: { bpm: 90 } } }], ...rest } = over;
  const store = {
    spent: vi.fn<ServiceDeps['store']['spent']>(async () => 0),
    quota: vi.fn<ServiceDeps['store']['quota']>(async () => QUOTA),
    blocked: vi.fn<ServiceDeps['store']['blocked']>(async () => null),
    offend: vi.fn<ServiceDeps['store']['offend']>(async () => null),
    throttle: vi.fn<ServiceDeps['store']['throttle']>(async () => null),
    reserve: vi.fn<ServiceDeps['store']['reserve']>(async () => ({ ...QUOTA, used: 4 })),
    releaseSlot: vi.fn<ServiceDeps['store']['releaseSlot']>(async () => undefined),
    claimRetry: vi.fn<ServiceDeps['store']['claimRetry']>(async () => false),
    retained: vi.fn<ServiceDeps['store']['retained']>(async () => false),
    releaseRetry: vi.fn<ServiceDeps['store']['releaseRetry']>(async () => undefined),
    remember: vi.fn<ServiceDeps['store']['remember']>(async () => false),
    settle: vi.fn<ServiceDeps['store']['settle']>(async () => ({ ...QUOTA, used: 4 })),
    spend: vi.fn<ServiceDeps['store']['spend']>(async () => false),
    routeTurn: vi.fn<ServiceDeps['store']['routeTurn']>(async () => undefined),
    passTurn: vi.fn<ServiceDeps['store']['passTurn']>(async () => false),
    forgive: vi.fn<ServiceDeps['store']['forgive']>(async () => false),
    questions: vi.fn<ServiceDeps['store']['questions']>(async () => QUESTIONS_LEFT),
    askQuestion: vi.fn<ServiceDeps['store']['askQuestion']>(async () => ({ ...QUESTIONS_LEFT, used: 4 })),
    releaseQuestion: vi.fn<ServiceDeps['store']['releaseQuestion']>(async () => undefined),
  };
  const journal = {
    record: vi.fn<ServiceDeps['journal']['record']>(async () => undefined),
    recordBlocked: vi.fn<ServiceDeps['journal']['recordBlocked']>(async () => undefined),
    mark: vi.fn<ServiceDeps['journal']['mark']>(async () => undefined),
  };
  const notes = {
    read: vi.fn<ServiceDeps['notes']['read']>(async () => null),
    record: vi.fn<ServiceDeps['notes']['record']>(async () => undefined),
  };
  const complete = vi.fn<(request: ModelRequest) => Promise<Completion>>(async () => ({ calls, usage }));
  let clock = 0;
  const all: ServiceDeps = {
    identify: vi.fn<ServiceDeps['identify']>(async () => USER),
    store,
    journal,
    notes,
    model: { complete },
    modelName: 'claude-haiku-5-5',
    monthlyBudgetUsd: 50,
    alert: vi.fn<ServiceDeps['alert']>(async () => undefined),
    logFailure: vi.fn<ServiceDeps['logFailure']>(),
    now: () => NOW,
    clock: () => (clock += 250),
    ...rest,
  };
  return { all, store, journal, notes, complete };
}

