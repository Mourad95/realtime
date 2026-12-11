import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { body, deps } from '../test/service-deps';
import { REASONING_EFFORT } from './anthropic';
import { editLanguageReminder, RETRY_HINTS, SLICED, TOLD, TOLD_REMINDER } from './prompt';
import { SAID, TELL } from './said';
import type { RollContextData } from './context/roll-context';
import { scoreEdit } from './service';

const rollGolden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/roll-golden.json'), 'utf8')) as { data: RollContextData }[];

/** Le catalogue réfléchi de la partition (`reasonsFor`), celui des tranches en préprod. */
const REFLECTIVE = 'b0d9c181';
const WRITTEN = [
  { command: 'write_notes', params: { part: 2, staff: 1, bars: [{ measure: 1, notes: 'C4/q E4/q G4/h' }] } },
  { command: 'write_notes', params: { part: 2, staff: 2, bars: [{ measure: 1, notes: 'C3/w' }] } },
];
const told = (over: Record<string, unknown> = {}) => body({ catalogVersion: REFLECTIVE, request: 'ajoute un 2e piano en accords sur 1-48', retry: { commands: WRITTEN, error: TOLD }, ...over });
const SAY = 'J’ai ajouté un 2e piano qui joue les accords de la mélodie, mesures 1 à 48.';
const tell = (message: unknown) => ({ name: TELL, input: { [SAID]: message } });

describe('scoreEdit, la phrase réfléchie finale (recette préprod du 2026-11-19 : « C’est fait » après 1-48)', () => {
  it('part en réflexion, au même effort et avec les mêmes outils que le premier tour, la consigne de la phrase dans le tour', async () => {
    const { all, complete } = deps({ calls: [tell(SAY)] });
    await scoreEdit(all, told(), 'c');
    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0]![0];
    expect(request).toMatchObject({ reasoning: true, effort: REASONING_EFFORT });
    expect(request.forcedTool).toBeUndefined();
    expect(request.tools.at(-1)!.name).toBe(TELL);
    expect(request.turn).toContain(`=> ${TOLD}`);
    expect(request.turn).toContain('Never send an edit command again');
  });

  it('redit la langue de la demande et ne fait dire que ce qui a été écrit (recette du 2026-11-19, requestId 0c507075 et 2931fea9)', async () => {
    const { all, complete } = deps({ calls: [tell(SAY)] });
    await scoreEdit(all, told(), 'c');
    const { turn } = complete.mock.calls[0]![0];
    expect(turn).toContain('one sentence, in the language of the words in <request> (an English request gets an English sentence), never the language of the score, its title or its lyrics,');
    expect(turn).toContain('never a part, a bar or music they did not change, even when the request asked for it');
    expect(turn).not.toContain('written in several calls');
  });

  it('dit la consigne de toute modification, pas celle d’une composition entière (revue PR 3060, fils 21468, 21469, 21470)', async () => {
    const moved = [{ command: 'transpose', target: { scope: 'measures', fromMeasure: 1 }, params: { semitones: 2 } }];
    const { all, complete } = deps({ calls: [tell('J’ai monté toute la partition d’un ton.')] });
    await scoreEdit(all, told({ request: 'monte tout d’un ton', retry: { commands: moved, error: TOLD } }), 'c');
    const { turn } = complete.mock.calls[0]![0];
    expect(turn).toContain(RETRY_HINTS[TOLD]!);
    expect(turn).toContain('a transposition');
    expect(turn).toContain('never that the whole request is done when they cover only part of it');
    expect(turn).not.toContain('the whole edit for this request');
  });

  it('vaut pour toute modification appliquée, pas seulement des tranches : une partie ajoutée sans notes', async () => {
    const added = [{ command: 'add_part', params: { instrument: 'piano' } }];
    const { all } = deps({ calls: [tell('J’ai ajouté une partie de piano, encore vide.')] });
    const answered = await scoreEdit(all, told({ retry: { commands: added, error: TOLD } }), 'c');
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ commands: added, say: 'J’ai ajouté une partie de piano, encore vide.' });
  });

  it('rend les commandes reçues avec la phrase du modèle : aucune nouvelle modification', async () => {
    const { all, journal } = deps({ calls: [{ name: 'write_notes', input: { params: { part: 1, staff: 1, bars: [{ measure: 9, notes: 'C4/w' }] } } }, tell(SAY)] });
    const answered = await scoreEdit(all, told(), 'c');
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ commands: WRITTEN, say: SAY });
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'commands', say: SAY }));
  });

  it('tell seul, sans autre appel, ne relance pas le modèle (la relance sans tell de firstOf ne servirait à rien)', async () => {
    const { all, complete } = deps({ calls: [tell(SAY)] });
    const answered = await scoreEdit(all, told(), 'c');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(answered.body).toMatchObject({ commands: WRITTEN, say: SAY });
  });

  it('une phrase rejetée par editSayFault part sans say : le front garde son texte de secours', async () => {
    const { all, journal } = deps({ calls: [tell('write_notes posé')] });
    const answered = await scoreEdit(all, told(), 'c');
    expect(answered.body).toMatchObject({ commands: WRITTEN });
    expect(answered.body).not.toHaveProperty('say');
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ sayRejected: expect.any(String) }));
  });

  it('sans phrase du modèle, les commandes reviennent seules', async () => {
    const { all } = deps({ calls: [] });
    const answered = await scoreEdit(all, told(), 'c');
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ commands: WRITTEN });
    expect(answered.body).not.toHaveProperty('say');
  });

  it('la phrase d’un refuse ou d’un clarify n’est jamais celle des commandes : seule celle de tell compte (fil 20909)', async () => {
    const refusal = { name: 'refuse', input: { params: { reason: 'unsupported', [SAID]: 'Je ne peux pas modifier davantage la partition.' } } };
    const question = { name: 'clarify', input: { params: { missing: 'which_part', [SAID]: 'Quelle partie veux-tu modifier ?' } } };
    for (const calls of [[refusal], [question]]) {
      const { all, journal } = deps({ calls });
      const answered = await scoreEdit(all, told(), 'c');
      expect(answered.body).toMatchObject({ commands: WRITTEN });
      expect(answered.body).not.toHaveProperty('say');
      // Le journal garde ce que le modèle a appelé, que rien n'a rendu (fil 20911).
      expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'commands', calls: expect.stringContaining(calls[0]!.name) }));
    }
    const { all } = deps({ calls: [question, tell(SAY)] });
    expect((await scoreEdit(all, told(), 'c')).body).toMatchObject({ commands: WRITTEN, say: SAY });
  });

  it('tell seul : rien d’autre au journal que le tour', async () => {
    const { all, journal } = deps({ calls: [tell(SAY)] });
    await scoreEdit(all, told(), 'c');
    expect(journal.record).toHaveBeenCalledWith(expect.not.objectContaining({ calls: expect.anything() }));
  });

  it('un catalogue sans réflexion, sans outil tell, refuse ce code avant tout appel payé (fil 20910)', async () => {
    const { all, complete } = deps();
    const refused = await scoreEdit(all, told({ catalogVersion: '8b3343ec' }), 'c');
    expect(refused.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
  });

  it('le piano roll refuse ce code, qu’il n’envoie pas', async () => {
    const { all, complete } = deps();
    const refused = await scoreEdit(all, body({ catalogVersion: '27867157', partKinds: [], context: rollGolden[0]!.data, request: 'écris la suite', retry: { commands: [{ command: 'write_notes' }], error: TOLD } }), 'c');
    expect(refused.status).toBe(400);
    expect(complete).not.toHaveBeenCalled();
    // Le même corps sans ce code passe : le refus vient bien du code.
    const accepted = await scoreEdit(all, body({ catalogVersion: '27867157', partKinds: [], context: rollGolden[0]!.data, request: 'écris la suite', retry: { commands: [{ command: 'write_notes' }], error: 'invalid_params' } }), 'c');
    expect(accepted.status).not.toBe(400);
  });
});

describe('scoreEdit, la langue de l’écran au modèle d’Édition (journal prod du 2026-11-29, compte à l’interface japonaise)', () => {
  const reminder = (lang: string) => `<reminder>\n${editLanguageReminder(lang)}\n</reminder>`;
  const turnOf = async (over: Record<string, unknown>) => {
    const { all, complete } = deps({ calls: [tell(SAY)] });
    await scoreEdit(all, body({ catalogVersion: REFLECTIVE, ...over }), 'c');
    return complete.mock.calls[0]![0].turn;
  };

  it('le premier tour réfléchi finit par la langue de l’écran', async () => {
    expect((await turnOf({ lang: 'ja' })).endsWith(reminder('ja'))).toBe(true);
    expect(await turnOf({})).not.toContain('<reminder>');
  });

  it('la phrase finale TOLD : la langue de l’écran remplace TOLD_REMINDER', async () => {
    const turn = await turnOf({ lang: 'fr', request: 'add a cello part', retry: { commands: WRITTEN, error: TOLD } });
    expect(turn.endsWith(reminder('fr'))).toBe(true);
    expect(turn).not.toContain(TOLD_REMINDER);
  });

  it('ni les relances sans réflexion ni les catalogues figés : leurs outils n’ont ni `message` ni `tell`', async () => {
    const sliced = { commands: [{ command: 'read_notes', params: { fromMeasure: 1, toMeasure: 4 } }], error: SLICED };
    expect(await turnOf({ lang: 'ja', retry: sliced })).not.toContain(editLanguageReminder('ja'));
    expect(await turnOf({ lang: 'ja', partKinds: ['piano', 'drums'], retry: { commands: [], error: 'drum_part_added_silent_insert_drum_on_bars_asked' } })).not.toContain(editLanguageReminder('ja'));
    expect(await turnOf({ lang: 'ja', catalogVersion: '8b3343ec' })).not.toContain(editLanguageReminder('ja'));
  });
});
