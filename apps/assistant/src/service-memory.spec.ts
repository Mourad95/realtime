import { describe, expect, it } from 'vitest';
import { body, deps } from '../test/service-deps';
import { scoreEdit } from './service';

describe('scoreEdit et la mémoire commune', () => {
  it('mémoire commune : la réponse de l’analyste arrive au modèle, sept entrées se refusent', async () => {
    const { all, complete } = deps();
    const answer = { question: 'Que proposes-tu ?', say: 'Je propose de doubler la basse.' };
    const edit = { request: 'ajoute trois mesures', commands: [{ command: 'add_measures', params: { count: 3 } }] };
    expect((await scoreEdit(all, body({ history: [edit, answer], request: 'fais-le' }), 'c')).status).toBe(200);
    expect(complete.mock.lastCall![0].turn).toContain('Que proposes-tu ? => you answered: Je propose de doubler la basse.');
    expect(await scoreEdit(all, body({ history: Array(7).fill(answer) }), 'c')).toEqual({ status: 400, body: { error: 'invalid_body' } });
  });
});
