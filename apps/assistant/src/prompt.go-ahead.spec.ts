import { describe, expect, it } from 'vitest';
import { composeTurn, editLanguageReminder, GO_AHEAD_RETRY, TOLD } from './prompt';

/** Recette préprod du 2026-12-02 : « yes » après l'offre d'une guitare et de son solo, guitare vide et phrase en français. */
describe('accord bref après une réponse de l’analyste', () => {
  const tempo = { command: 'set_tempo', params: { bpm: 90 } };
  it('un accord bref après une offre : la relance rappelle l’offre, la langue suit la dernière réponse ; sans réponse en dernier, rien ne change', () => {
    const offer = { question: 'Add a guitar solo', say: 'I can add an electric guitar part and write a solo on bars 1 to 8. Want me to do that?' };
    const edit = { request: 'tempo 90', commands: [tempo] };
    const room = { commands: [{ command: 'add_part', params: { instrument: 'electric guitar' } }], error: 'added_already_in_score_never_add_again_do_the_rest_or_refuse' as const };
    const after = composeTurn({ context: 'c', history: [offer], request: 'yes', lang: 'fr', retry: room });
    expect(after).toContain(`${GO_AHEAD_RETRY}\n</retry>`);
    expect(after.endsWith(`<reminder>\n${editLanguageReminder('fr', true)}\n</reminder>`)).toBe(true);
    expect(editLanguageReminder('fr', true)).toContain('language of your latest answer in <history>');
    expect(editLanguageReminder('fr', false)).toBe(editLanguageReminder('fr'));
    expect(composeTurn({ context: 'c', history: [offer], request: 'yes', lang: 'fr', retry: { commands: [tempo], error: TOLD } })).not.toContain(GO_AHEAD_RETRY);
    expect(composeTurn({ surface: 'roll', context: 'c', history: [offer], request: 'yes', retry: room })).not.toContain(GO_AHEAD_RETRY);
    expect(composeTurn({ context: 'c', history: [offer], request: 'yes', lang: 'fr' })).not.toContain(GO_AHEAD_RETRY);
    for (const history of [[], [edit], [offer, edit]]) {
      const turn = composeTurn({ context: 'c', history, request: 'yes', lang: 'fr', retry: room });
      expect(turn).not.toContain(GO_AHEAD_RETRY);
      expect(turn.endsWith(`<reminder>\n${editLanguageReminder('fr')}\n</reminder>`)).toBe(true);
    }
  });
});
