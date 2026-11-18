import { describe, expect, it } from 'vitest';
import { body, deps } from '../test/service-deps';
import { WRITE_DEADLINE_MS } from './anthropic';
import { scoreEdit } from './service';

describe('scoreEdit, délai des relances d’écriture', () => {
  it('une relance par tranche impose write_notes et porte sa consigne', async () => {
    const { all, complete } = deps();
    const slice = await scoreEdit(all, body({ retry: { commands: [{ command: 'read_notes' }], error: 'notes_added_for_these_bars_only_write_them' } }), 'f');
    expect(slice.status).not.toBe(400);
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: 'write_notes', turn: expect.stringContaining('the later bars come in another call') }));
  });

  it('une relance d’écriture de la partition garde WRITE_DEADLINE_MS ; le premier tour et les autres relances, DEADLINE_MS par défaut', async () => {
    const { all, complete } = deps();
    const commands = [{ command: 'read_notes' }];
    await scoreEdit(all, body({ retry: { commands, error: 'notes_added_for_these_bars_only_write_them' } }), 'c');
    expect(complete.mock.lastCall![0].budgetMs).toBe(WRITE_DEADLINE_MS);
    await scoreEdit(all, body({ retry: { commands, error: 'write_refused_write_real_notes_that_fit_each_bar' } }), 'c');
    expect(complete.mock.lastCall![0].budgetMs).toBe(WRITE_DEADLINE_MS);
    await scoreEdit(all, body({ retry: { commands, error: 'invalid_params' } }), 'c');
    expect(complete.mock.lastCall![0].budgetMs).toBeUndefined();
    await scoreEdit(all, body(), 'c');
    expect(complete.mock.lastCall![0].budgetMs).toBeUndefined();
  });
});
