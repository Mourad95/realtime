import { describe, expect, it } from 'vitest';
import { body, deps, QUOTA, usage } from '../test/service-deps';
import { costUsd, ProviderError } from './anthropic';
import { INSTRUCTIONS, instructionsFor, MISSING_PART_CLARIFY, MISSING_PART_RULE, PLAIN_INSTRUCTIONS } from './prompt';
import { SAID, TELL } from './said';
import { scoreEdit } from './service';

/** L'Édition réfléchie et rédigée (spec 2026-11-15-chopy-edition-reflechie §2.2, §2.3), sur le dernier catalogue. */
const latest = (over: Record<string, unknown> = {}) => body({ catalogVersion: '92483329', ...over });
const asked = (message: unknown) => ({ name: 'clarify', input: { params: { missing: 'which_notes', [SAID]: message } } });
const told = (message: unknown) => ({ name: TELL, input: { [SAID]: message } });
const refused = (message: unknown) => ({ name: 'refuse', input: { params: { reason: 'unsupported', [SAID]: message } } });

describe('scoreEdit réfléchi', () => {
  it('le dernier catalogue part avec la réflexion, sans outil forcé, la phrase exigée dans clarify et refuse seulement', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, latest({ retry: { commands: [{ command: 'read_notes', params: { fromMeasure: 1, toMeasure: 2 } }], error: 'notes_added_to_score_now_write_them' } }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ reasoning: true, effort: 'low', instructions: INSTRUCTIONS });
    expect(request.forcedTool).toBeUndefined();
    const said = request.tools.filter(({ input_schema }) => input_schema.properties?.params?.properties?.[SAID]).map(({ name }) => name);
    expect(said.sort()).toEqual(['clarify', 'refuse']);
    expect(request.tools.at(-1)!.name).toBe(TELL);
  });

  it.each(['added_already_in_score_never_add_again_do_the_rest_or_refuse', 'drum_part_hit_in_one_bar_only_repeat_it_on_the_bars_asked', 'drum_part_added_silent_insert_drum_on_bars_asked'])('la relance %s part comme la variante D : sans réflexion ni phrase, en any, consignes sans l’Édition réfléchie', async (error) => {
    const { all, complete } = deps();
    await scoreEdit(all, latest({ retry: { commands: [{ command: 'add_part', params: { name: 'Drums' } }], error } }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request.reasoning).toBeUndefined();
    expect(request.effort).toBeUndefined();
    expect(request.forcedTool).toBeUndefined();
    expect(request.instructions).toBe(PLAIN_INSTRUCTIONS);
    expect(INSTRUCTIONS.startsWith(`${PLAIN_INSTRUCTIONS}\n`)).toBe(true);
    expect(request.tools.some(({ name }) => name === TELL)).toBe(false);
    expect(request.tools.some(({ input_schema }) => input_schema.properties?.params?.properties?.[SAID])).toBe(false);
  });

  it('la relance sans réflexion d’un catalogue figé avant le rythme par rôle (2f67ff4e) garde sa consigne de rythme', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, body({ catalogVersion: '2f67ff4e', retry: { commands: [{ command: 'add_part', params: { name: 'Drums' } }], error: 'added_already_in_score_never_add_again_do_the_rest_or_refuse' } }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request.reasoning).toBeUndefined();
    expect(request.instructions).toContain('Rhythm or note values is simplify_rhythm');
    expect(request.instructions).not.toContain('broken_chords');
  });

  it('92483329 : la cible montre pitch au modèle sur une hauteur nommée seulement, la réflexion comprise', async () => {
    const pitched = async (request: string) => {
      const { all, complete } = deps();
      await scoreEdit(all, latest({ request }), 'c');
      return complete.mock.calls[0]![0].tools.filter(({ input_schema }) => input_schema.properties?.target?.properties?.pitch).map(({ name }) => name);
    };
    expect(await pitched('raise every E by a step')).toEqual(['transpose', 'step_diatonic']);
    // « tous les do » : refusé en préprod du 2026-12-02, faute de déclencheur sur do, la, si.
    expect(await pitched('Monte tous les do d’un ton')).toEqual(['transpose', 'step_diatonic']);
    expect(await pitched('monte la mélodie d’un ton')).toEqual([]);
    expect(await pitched('Cada si sube un tono')).toEqual(['transpose', 'step_diatonic']);
    // do, la, si ne se lisent qu'après un quantificateur roman : « first do », « all la » restent des mots anglais.
    expect(await pitched('Move the first do up a tone')).toEqual([]);
  });

  it('47f05f2f, figé à la livraison de 92483329, garde ses consignes et, à la relance sans réflexion, le rythme par rôle', async () => {
    expect(instructionsFor('47f05f2f')).toBe(INSTRUCTIONS);
    const { all, complete } = deps();
    await scoreEdit(all, body({ catalogVersion: '47f05f2f', retry: { commands: [{ command: 'add_part', params: { name: 'Drums' } }], error: 'added_already_in_score_never_add_again_do_the_rest_or_refuse' } }), 'c');
    expect(complete.mock.calls[0]![0].instructions).toBe(PLAIN_INSTRUCTIONS);
  });

  it('un catalogue figé (31ef51d7) garde l’outil forcé, sans réflexion ni phrase', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, body({ catalogVersion: '31ef51d7' }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request.reasoning).toBeUndefined();
    expect(request.effort).toBeUndefined();
    expect(request.tools.some(({ input_schema }) => input_schema.properties?.params?.properties?.[SAID])).toBe(false);
    expect(request.tools.some(({ name }) => name === TELL)).toBe(false);
  });

  it('73dd9d34, figé à la livraison de b0d9c181, garde la réflexion et la phrase, sans la règle de la portée absente', async () => {
    const { all, complete } = deps();
    await scoreEdit(all, body({ catalogVersion: '73dd9d34' }), 'c');
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ reasoning: true, effort: 'low' });
    // Le texte figé lui-même est tenu par sa fixture (`prompt.spec.ts`) ; l'audit du 2026-11-22 ne s'y applique pas.
    expect(request.instructions).toBe(instructionsFor('73dd9d34', 'score'));
    expect(request.instructions).not.toContain(MISSING_PART_RULE);
    expect(request.instructions).not.toContain(MISSING_PART_CLARIFY);
    expect(request.instructions).toContain('chord symbols, shifting notes in time, selecting');
    expect(request.instructions).toContain('playing or listening');
    expect(request.forcedTool).toBeUndefined();
    expect(request.tools.at(-1)!.name).toBe(TELL);
  });

  it('des commandes et tell : la phrase part avec elles, au journal dans say, answer gardant les commandes (§2.2 bis)', async () => {
    const said = 'J’ai passé le tempo à 90 sur toute la pièce.';
    const { all, journal } = deps({ calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } } }, told(said)] });
    expect(await scoreEdit(all, latest(), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], say: said, quota: QUOTA } });
    const entry = journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'commands', say: said });
    expect(JSON.parse(entry.answer!)).toEqual([{ command: 'set_tempo', params: { bpm: 90 } }]);
  });

  it('la phrase d’une modification rejetée part sans elle, au journal avec son motif ; une lecture seule perd la sienne', async () => {
    const coded = 'J’ai appelé set_tempo.';
    const one = deps({ calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } } }, told(coded)] });
    expect(await scoreEdit(one.all, latest(), 'c')).toEqual({ status: 200, body: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }], quota: QUOTA } });
    expect(one.journal.record.mock.calls[0]![0]).toMatchObject({ result: 'commands', sayRejected: 'say_code', say: coded });
    const read = deps({ calls: [{ name: 'read_notes', input: { params: { fromMeasure: 1, toMeasure: 2 } } }, told('Je lis les mesures 1 et 2.')] });
    const outcome = await scoreEdit(read.all, latest(), 'c');
    expect(outcome.body).not.toHaveProperty('say');
    expect(read.journal.record.mock.calls[0]![0]).not.toHaveProperty('say');
  });

  it('une question et tell ne se rejouent pas : la phrase de la question l’emporte', async () => {
    const question = 'Quelles mesures veux-tu passer en bémols ?';
    const { all, complete } = deps({ calls: [asked(question), told('Fait.')] });
    expect(await scoreEdit(all, latest(), 'c')).toEqual({ status: 200, body: { clarify: 'which_notes', say: question, quota: QUOTA } });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('clarify et refuse rendent leur phrase, retirée de l’appel avant le juge, et le journal la garde dans answer', async () => {
    const question = 'Quelles mesures veux-tu passer en bémols : toute la partition, ou un passage ?';
    const one = deps({ calls: [asked(question)] });
    expect(await scoreEdit(one.all, latest(), 'c')).toEqual({ status: 200, body: { clarify: 'which_notes', say: question, quota: QUOTA } });
    expect(one.journal.record.mock.calls[0]![0]).toMatchObject({ result: 'clarify', code: 'which_notes', answer: question });
    expect(one.journal.record.mock.calls[0]![0]).not.toHaveProperty('sayRejected');
    const undo = 'Je ne peux pas revenir en arrière moi-même : le bouton Annuler défait la dernière modification.';
    const two = deps({ calls: [refused(undo)] });
    expect(await scoreEdit(two.all, latest(), 'c')).toEqual({ status: 200, body: { refuse: 'unsupported', say: undo, quota: QUOTA } });
  });

  it('une phrase rejetée part sans elle, jamais en 503 : le tour garde son résultat, le journal son texte et son motif', async () => {
    const coded = 'Refus unsupported : utilise transpose_to_key.';
    const { all, journal } = deps({ calls: [refused(coded)] });
    expect(await scoreEdit(all, latest(), 'c')).toEqual({ status: 200, body: { refuse: 'unsupported', quota: QUOTA } });
    expect(journal.record.mock.calls[0]![0]).toMatchObject({ result: 'refuse', code: 'unsupported', sayRejected: 'say_code', answer: coded });
    const odd = deps({ calls: [asked({ texte: 'x' })] });
    expect(await scoreEdit(odd.all, latest(), 'c')).toEqual({ status: 200, body: { clarify: 'which_notes', quota: QUOTA } });
    expect(odd.journal.record.mock.calls[0]![0]).toMatchObject({ sayRejected: 'say_not_text', answer: '{"texte":"x"}' });
  });

  it('une sortie invalide (not_understood) ne porte jamais de phrase, même si le modèle en a écrit une', async () => {
    const { all, journal } = deps({ calls: [asked('Lesquelles ?'), { name: 'set_tempo', input: { params: { bpm: 'vite' } } }] });
    const outcome = await scoreEdit(all, latest(), 'c');
    expect(outcome).toMatchObject({ status: 200, body: { refuse: 'not_understood' } });
    expect(outcome.body).not.toHaveProperty('say');
    expect(journal.record.mock.calls.at(-1)![0]).not.toHaveProperty('sayRejected');
  });

  it('une réponse sans appel est relancée une fois en any, sans réflexion, dans le temps restant ; l’usage des deux tours compte', async () => {
    const { all, complete, journal } = deps();
    complete.mockResolvedValueOnce({ calls: [], usage });
    expect(await scoreEdit(all, latest(), 'c')).toMatchObject({ status: 200, body: { commands: [{ command: 'set_tempo' }] } });
    expect(complete).toHaveBeenCalledTimes(2);
    const again = complete.mock.calls[1]![0];
    expect(again.reasoning).toBeUndefined();
    expect(again.effort).toBe('low');
    expect(again.forcedTool).toBeUndefined();
    expect(again.tools.map(({ name }: { name: string }) => name)).not.toContain('tell');
    expect(again.budgetMs).toBeGreaterThan(0);
    const entry = journal.record.mock.calls[0]![0];
    expect(entry.usage).toEqual({ input: 2 * usage.input, cacheRead: 2 * usage.cacheRead, cacheWrite: 0, output: 2 * usage.output });
    expect(entry.costUsd).toBe(costUsd('claude-haiku-5-5', usage, usage));
  });

  it('tell seul n’agit pas : le tour est relancé comme une réponse sans appel', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValueOnce({ calls: [told('Je monte le tempo.')], usage });
    expect(await scoreEdit(all, latest(), 'c')).toMatchObject({ status: 200, body: { commands: [{ command: 'set_tempo' }] } });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('la relance en échec chez le fournisseur laisse le premier tour au juge : not_understood, pas de 503', async () => {
    const { all, complete, journal } = deps();
    complete.mockResolvedValueOnce({ calls: [], usage }).mockRejectedValueOnce(new ProviderError('HTTP 529', 'req_1'));
    expect(await scoreEdit(all, latest(), 'c')).toMatchObject({ status: 200, body: { refuse: 'not_understood' } });
    expect(journal.record.mock.calls[0]![0]).toMatchObject({ result: 'invalid', costUsd: costUsd('claude-haiku-5-5', usage) });
  });

  it('un refus du modèle ou un catalogue figé ne se relancent pas', async () => {
    const refusal = deps();
    refusal.complete.mockResolvedValueOnce({ calls: [], usage, refusal: 'cyber' });
    expect(await scoreEdit(refusal.all, latest(), 'c')).toMatchObject({ status: 200, body: { refuse: 'out_of_scope' } });
    expect(refusal.complete).toHaveBeenCalledTimes(1);
    const pinned = deps();
    pinned.complete.mockResolvedValueOnce({ calls: [], usage });
    await scoreEdit(pinned.all, body({ catalogVersion: '31ef51d7' }), 'c');
    expect(pinned.complete).toHaveBeenCalledTimes(1);
  });
});
