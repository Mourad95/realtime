import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { body, deps } from '../test/service-deps';
import { WRITE_DEADLINE_MS } from './anthropic';
import { PLAIN_INSTRUCTIONS } from './prompt';
import type { RollContextData } from './context/roll-context';
import { scoreEdit } from './service';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/roll-golden.json'), 'utf8')) as { data: RollContextData }[];
const roll = (over: Record<string, unknown> = {}) => body({ catalogVersion: '27867157', partKinds: [], context: golden[0]!.data, request: 'écris la suite', ...over });

describe('scoreEdit, délai des relances d’écriture', () => {
  it('une relance par tranche impose write_notes et porte sa consigne', async () => {
    const { all, complete } = deps();
    const slice = await scoreEdit(all, body({ retry: { commands: [{ command: 'read_notes' }], error: 'notes_added_for_these_bars_only_write_them' } }), 'f');
    expect(slice.status).not.toBe(400);
    expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ forcedTool: 'write_notes', turn: expect.stringContaining('the later bars come in another call') }));
  });

  it('sous le catalogue réfléchi, la relance par tranche sort de la réflexion et force write_notes (recette préprod du 2026-11-18)', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, body({ catalogVersion: 'b0d9c181', retry: { commands: [{ command: 'read_notes', params: { fromMeasure: 1, toMeasure: 24 } }], error: 'notes_added_for_these_bars_only_write_them' } }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ forcedTool: 'write_notes', instructions: PLAIN_INSTRUCTIONS, budgetMs: WRITE_DEADLINE_MS });
    expect(request.reasoning).toBeUndefined();
    expect(request.effort).toBeUndefined();
    expect(request.turn).toContain('the later bars come in another call');
  });

  it('sur le roll réfléchi (ee46c82a), une relance par tranche garde la réflexion : la sortie ne vaut que pour la partition', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, roll({ catalogVersion: 'ee46c82a', retry: { commands: [{ command: 'read_notes' }], error: 'notes_added_for_these_bars_only_write_them' } }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request.reasoning).toBe(true);
    expect(request.forcedTool).toBeUndefined();
    expect(request.instructions).not.toBe(PLAIN_INSTRUCTIONS);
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

  it('sur le catalogue réfléchi b0d9c181, une relance par tranche réfléchit sans outil forcé et garde WRITE_DEADLINE_MS', async () => {
    const { all, complete } = deps();
    const slice = await scoreEdit(all, body({ catalogVersion: 'b0d9c181', retry: { commands: [{ command: 'read_notes' }], error: 'notes_added_for_these_bars_only_write_them' } }), 'f');
    expect(slice.status).not.toBe(400);
    const sent = complete.mock.lastCall![0];
    expect(sent).toMatchObject({ budgetMs: WRITE_DEADLINE_MS, reasoning: true });
    expect(sent.forcedTool).toBeUndefined();
  });

  it('le piano roll refuse le code de tranche, qu’il n’envoie pas', async () => {
    const { all, complete } = deps();
    const refused = await scoreEdit(all, roll({ retry: { commands: [{ command: 'write_notes' }], error: 'notes_added_for_these_bars_only_write_them' } }), 'c');
    expect(refused.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  });

  it('le piano roll garde DEADLINE_MS, même sur une relance d’écriture', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, roll({ retry: { commands: [{ command: 'write_notes' }], error: 'write_refused_write_real_notes_that_fit_each_bar' } }), 'c');
    expect(complete).toHaveBeenCalled();
    expect(complete.mock.lastCall![0].budgetMs).toBeUndefined();
  });
});
