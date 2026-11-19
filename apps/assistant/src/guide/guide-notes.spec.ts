import { describe, expect, it, vi } from 'vitest';
import { type Completion } from '../anthropic';
import { deps, NOW, usage } from '../../test/service-deps';
import { guideInstructions, guideTurnText } from './guide-prompt';
import { guide, judgeGuide, noteOf, TURN_DEADLINE_MS, type GuideReply, type JudgeContext } from './guide';

/** Le carnet du guide (spec front 2026-11-18-chopy-guide-hub §5.6, D9) : lu en tête de tour, écrit après jugement. */

const output = (reply: Record<string, unknown>, need?: Record<string, unknown>): Completion => ({ calls: [], usage, text: JSON.stringify({ reply, ...(need ? { need } : {}) }) });
const SAY = { kind: 'say', language: 'French', say: 'Le PDF est dans le menu Télécharger de la partition.', offer: 'none', app: 'none' };
const GUIDE = { kind: 'guide' };
const NEED = { instrument_app: 'guitarconvert' };
/** La forme `guide` avec ce que la demande dit des questions. */
const guiding = (said: Record<string, string>, need?: Record<string, unknown>): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ said: { target: 'unknown', source: 'unknown', content: 'unknown', mode: 'unknown', ...said }, reply: GUIDE, ...(need ? { need } : {}) }) });
const free: JudgeContext = { offerPlan: 'free' };

describe('carnet dans le tour', () => {
  it('le bloc <notes> suit la dernière conversion : valeurs fermées et âges, jamais une date', () => {
    const text = guideTurnText({
      plan: 'free',
      request: 'et pour la basse ?',
      notes: { need: { app: 'guitarconvert' }, lastRoute: { app: 'guitarconvert', mode: 'arrangement', daysAgo: 3 }, lastOffer: { plan: 'galaxy', daysAgo: 0 } },
    });
    expect(text).toContain(
      '</last_conversion>\n<notes>\ninstrument_app: guitarconvert\nlast_route: guitarconvert arrangement, 3 days ago\nlast_offer: galaxy, today\n</notes>\n<request>',
    );
    expect(guideTurnText({ plan: 'free', request: 'x', notes: { need: {}, lastRoute: { app: 'drumconvert', mode: 'transcription', daysAgo: 1 } } })).toContain('last_route: drumconvert transcription, 1 day ago');
  });

  it('sans carnet : aucun bloc', () => {
    expect(guideTurnText({ plan: 'free', request: 'x', notes: null })).not.toContain('<notes>');
    expect(guideTurnText({ plan: 'free', request: 'x' })).not.toContain('<notes>');
  });

  it('les consignes font du carnet un défaut, jamais un fait du compte, que la demande du moment l’emporte', () => {
    const text = guideInstructions();
    expect(text).toContain('<notes> is what this user said on earlier visits');
    expect(text).toContain('wins over it');
    expect(text).toContain('Never infer it from <page>, <app> or <last_conversion> alone');
  });
});

describe('besoin jugé', () => {
  it('l’instrument relevé par le modèle se garde, jamais un inconnu', () => {
    expect(judgeGuide(output(SAY, NEED), free).need).toEqual({ app: 'guitarconvert' });
    expect(judgeGuide(output(SAY, { instrument_app: 'unknown' }), free)).not.toHaveProperty('need');
  });

  it('rien de dit : pas de besoin, la réponse jugée reste identique', () => {
    const judged = judgeGuide(output(SAY, { instrument_app: 'unknown' }), free);
    expect(judged).not.toHaveProperty('need');
    expect(judged.reply).toEqual({ kind: 'say', say: SAY.say, offer: 'none', app: 'none' });
  });

  it('un besoin illisible se perd, jamais la réponse qu’il accompagne', () => {
    const judged = judgeGuide(output(SAY, { instrument_app: 'harpconvert' }), free);
    expect(judged.reply).toMatchObject({ kind: 'say' });
    expect(judged).not.toHaveProperty('need');
  });

  it('le résultat retenu par le questionnaire passe au-dessus de l’instrument relevé par le modèle', () => {
    const asked = { ...free, questionnaire: true };
    expect(judgeGuide(guiding({}, NEED), { ...asked, answers: { target: 'pianoconvert' } }).need).toEqual({ app: 'pianoconvert' });
    expect(judgeGuide(guiding({ target: 'bassconvert' }, NEED), asked).need).toEqual({ app: 'bassconvert' });
  });

  it('rien ne part (refus, sortie illisible, hors sujet) : aucun besoin', () => {
    expect(judgeGuide(output({ kind: 'out_of_scope' }, NEED), free)).not.toHaveProperty('need');
    expect(judgeGuide(output({ ...SAY, offer: 'pro' }, NEED), free)).not.toHaveProperty('need');
  });
});

describe('écriture au carnet', () => {
  const say: GuideReply = { kind: 'say', say: 'x', offer: 'galaxy', app: 'none' };

  it('le besoin que le carnet porte déjà n’est pas réécrit', () => {
    expect(noteOf(say, { app: 'guitarconvert' }, { need: { app: 'guitarconvert' } })).toEqual({ need: {}, offer: 'galaxy' });
    expect(noteOf(say, { app: 'bassconvert' }, { need: { app: 'guitarconvert' } })).toEqual({ need: { app: 'bassconvert' }, offer: 'galaxy' });
  });

  it('une route se note sans sa source ni les réponses ; une offre none ne se note pas', () => {
    const route: GuideReply = { kind: 'route', route: { app: 'pianoconvert', source: 'youtube', mode: 'arrangement' }, slots: { target: 'pianoconvert', source: 'youtube', content: 'absent' } };
    expect(noteOf(route)).toEqual({ need: {}, route: { app: 'pianoconvert', mode: 'arrangement' } });
    expect(noteOf({ ...say, offer: 'none' })).toEqual({ need: {} });
  });
});

describe('guide appelé, avec carnet', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;

  it('écrit ce que le tour apporte, sous le compte et à l’heure du tour', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValue(output({ ...SAY, offer: 'galaxy' }, NEED));
    await guide(all, { plan: 'free', request: 'x', notes: { need: { app: 'guitarconvert' } } }, base, 0);
    expect(notes.record).toHaveBeenCalledWith('u1', { need: {}, offer: 'galaxy' }, NOW);
  });

  it('rien de neuf : le carnet existant est seulement prolongé ; sans carnet, aucune écriture', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValue(output(SAY, NEED));
    await guide(all, { plan: 'free', request: 'x', notes: { need: { app: 'guitarconvert' } } }, base, 0);
    expect(notes.record).toHaveBeenCalledWith('u1', { need: {} }, NOW);
    notes.record.mockClear();
    complete.mockResolvedValue(output(SAY));
    await guide(all, { plan: 'free', request: 'x' }, base, 0);
    expect(notes.record).not.toHaveBeenCalled();
  });

  it('le carnet s’écrit en parallèle du journal, pas après lui', async () => {
    const { all, notes, complete } = deps();
    const order: string[] = [];
    let finish = () => {};
    vi.mocked(all.journal.record).mockImplementation(() => new Promise<void>((resolve) => { finish = () => { order.push('journal'); resolve(); }; }));
    notes.record.mockImplementation(async () => { order.push('carnet'); });
    complete.mockResolvedValue(output(SAY, NEED));
    const turn = guide(all, { plan: 'free', request: 'x' }, base, 0);
    await vi.waitFor(() => expect(order).toEqual(['carnet']));
    finish();
    await turn;
    expect(order).toEqual(['carnet', 'journal']);
  });

  it('hors sujet ou sortie illisible : rien au carnet', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValueOnce(output({ kind: 'out_of_scope' }, NEED)).mockResolvedValueOnce({ calls: [], usage, text: 'oops' });
    expect(await guide(all, { plan: 'free', request: 'x' }, base, 0)).toBe('refuse');
    expect(await guide(all, { plan: 'free', request: 'x' }, base, 0)).toBeNull();
    expect(notes.record).not.toHaveBeenCalled();
  });

  it('une écriture en échec se journalise, la réponse part quand même', async () => {
    const { all, notes, complete } = deps();
    notes.record.mockRejectedValue(new Error('mongo down'));
    complete.mockResolvedValue(output(SAY, NEED));
    expect(await guide(all, { plan: 'free', request: 'x' }, base, 0)).toMatchObject({ kind: 'say' });
    expect(all.logFailure).toHaveBeenCalledWith('carnet non écrit, utilisateur u1', expect.any(Error));
  });
});

describe('guide appelé : échéance et questionnaire', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;
  const NOTES = { need: { app: 'pianoconvert' } } as const;
  const turn = { plan: 'galaxy', request: 'comme la dernière fois', notes: NOTES, questionnaire: true } as const;

  it('un seul appel au modèle : le carnet ne répond jamais à la place de l’utilisateur', async () => {
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(guiding({}, { instrument_app: 'pianoconvert' }));
    expect(await guide(all, turn, base, 0)).toMatchObject({ kind: 'ask', question: 'target', slots: {} });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ code: 'ask:target' }));
  });

  it('l’échéance du tour borne le guide : le temps de l’aiguilleur et de l’identité est déduit', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValueOnce(guiding({ target: 'pianoconvert' }));
    await guide(all, turn, base, 250 - (TURN_DEADLINE_MS - 15_000));
    expect(complete.mock.calls[0]?.[0].budgetMs).toBe(15_000 - 250);
    const spent = deps();
    expect(await guide(spent.all, turn, base, 250 - TURN_DEADLINE_MS)).toBe('unavailable');
    expect(spent.complete).not.toHaveBeenCalled();
    expect(spent.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'deadline', usage: null, costUsd: 0 }));
  });

  it('la route du questionnaire s’écrit au carnet, sans la source', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValueOnce(guiding({ target: 'pianoconvert', source: 'youtube', content: 'alone' }));
    await guide(all, turn, base, 0);
    expect(notes.record).toHaveBeenCalledTimes(1);
    expect(notes.record).toHaveBeenCalledWith('u1', { need: {}, route: { app: 'pianoconvert', mode: 'transcription' } }, NOW);
  });
});
