import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { body, deps, REQUEST_ID, usage, USER } from '../test/service-deps';
import type { Completion } from './anthropic';
import { scoreAnalyze } from './analysis/analyze';
import type { IdentityResult } from './identity';
import { scoreRoute } from './route/route';
import { scoreEdit, type ServiceDeps } from './service';

const SCORE = (JSON.parse(readFileSync(join(__dirname, '../test/fixtures/context/golden.json'), 'utf8')) as { data: unknown }[])[0]!.data;
const ADA: IdentityResult = { kind: 'user', identity: { userId: 'u1', plan: 'free', support: false, renewsAt: null, email: 'ada@example.com' } };
const replying = (payload: unknown): Completion => ({ calls: [], usage, text: JSON.stringify(payload) });

/** Chaque point d'entrée qui journalise un tour : l'adresse rendue par le HUB doit atteindre l'entrée que lit le fil. */
const ENTRIES = [
  { name: 'scoreEdit', run: (made: ReturnType<typeof deps>) => scoreEdit(made.all, body(), 'c') },
  {
    name: 'scoreAnalyze',
    run: (made: ReturnType<typeof deps>) => {
      made.complete.mockResolvedValue(replying({ reply: { say: 'Do majeur.', bars: [] } }));
      return scoreAnalyze(made.all, { surface: 'score', context: SCORE, requestId: REQUEST_ID, turnId: '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f', question: 'Tonalité ?' }, 'c');
    },
  },
  {
    name: 'scoreRoute',
    run: (made: ReturnType<typeof deps>) => {
      made.complete.mockResolvedValue(replying({ route: 'edit' }));
      return scoreRoute(made.all, { surface: 'score', request: 'Transpose en sol' }, 'c');
    },
  },
];

describe('adresse du compte au journal du tour', () => {
  it.each(ENTRIES)('$name : jointe quand le HUB la rend', async ({ run }) => {
    const made = deps({ identify: vi.fn<ServiceDeps['identify']>(async () => ADA) });
    await run(made);
    expect(made.journal.record).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', email: 'ada@example.com' }));
  });

  it.each(ENTRIES)('$name : absente sans adresse du HUB', async ({ run }) => {
    const made = deps({ identify: vi.fn<ServiceDeps['identify']>(async () => USER) });
    await run(made);
    expect(made.journal.record).toHaveBeenCalledTimes(1);
    expect(made.journal.record.mock.calls[0]![0]).not.toHaveProperty('email');
  });
});
