import { describe, expect, it, vi } from 'vitest';
import { costUsd, DEADLINE_MS, MIN_ATTEMPT_MS, ProviderError, type Completion } from '../anthropic';
import { deps, NOW, usage } from '../../test/service-deps';
import { guideInstructions, guideTurnText } from './guide-prompt';
import { guide, judgeGuide, notedAnswers, noteOf, TURN_DEADLINE_MS, type GuideReply, type JudgeContext } from './guide';

/** Le carnet du guide (spec front 2026-11-18-chopy-guide-hub §5.6, D9) : lu en tête de tour, écrit après jugement. */

const output = (reply: Record<string, unknown>, need?: Record<string, unknown>): Completion => ({ calls: [], usage, text: JSON.stringify({ reply, ...(need ? { need } : {}) }) });
const SAY = { kind: 'say', language: 'French', say: 'Le PDF est dans le menu Télécharger de la partition.', offer: 'none', app: 'none' };
const ROUTE = { kind: 'route', language: 'French', say: 'Je vous ouvre PianoConvert.', app: 'pianoconvert', source: 'youtube', mode: 'arrangement', difficulty: 'simplified', format: 'pdf', content: 'solo' };
const NEED = { instrument_app: 'guitarconvert', content: 'band', format: 'guitarpro' };
const free: JudgeContext = { offerPlan: 'free' };

describe('carnet dans le tour', () => {
  it('le bloc <notes> suit la dernière conversion : valeurs fermées et âges, jamais une date', () => {
    const text = guideTurnText({
      plan: 'free',
      request: 'et pour la basse ?',
      notes: { need: { app: 'guitarconvert', format: 'guitarpro' }, lastRoute: { app: 'guitarconvert', mode: 'arrangement', difficulty: 'simplified', daysAgo: 3 }, lastOffer: { plan: 'galaxy', daysAgo: 0 } },
    });
    expect(text).toContain(
      '</last_conversion>\n<notes>\ninstrument_app: guitarconvert\nformat: guitarpro\nlast_route: guitarconvert arrangement simplified, 3 days ago\nlast_offer: galaxy, today\n</notes>\n<request>',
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
  it('le besoin du modèle se garde, sans les inconnus', () => {
    expect(judgeGuide(output(SAY, NEED), free).need).toEqual({ app: 'guitarconvert', content: 'band', format: 'guitarpro' });
    expect(judgeGuide(output(SAY, { instrument_app: 'unknown', content: 'unknown', format: 'pdf' }), free).need).toEqual({ format: 'pdf' });
  });

  it('rien de dit : pas de besoin, la réponse jugée reste identique', () => {
    const judged = judgeGuide(output(SAY, { instrument_app: 'unknown', content: 'unknown', format: 'unknown' }), free);
    expect(judged).not.toHaveProperty('need');
    expect(judged.reply).toEqual({ kind: 'say', say: SAY.say, offer: 'none', app: 'none' });
  });

  it('un besoin illisible se perd, jamais la réponse qu’il accompagne', () => {
    const judged = judgeGuide(output(SAY, { instrument_app: 'harpconvert', content: 'band', format: 'pdf' }), free);
    expect(judged.reply).toMatchObject({ kind: 'say' });
    expect(judged).not.toHaveProperty('need');
  });

  it('la route qualifie le besoin au-dessus du modèle, les réponses données au-dessus de tout', () => {
    expect(judgeGuide(output(ROUTE, { instrument_app: 'pianoconvert', content: 'band', format: 'midi' }), free).need).toEqual({ app: 'pianoconvert', content: 'solo', format: 'pdf' });
    expect(judgeGuide(output(ROUTE, NEED), { ...free, answers: { format: 'pdf', content: 'voice' } }).need).toMatchObject({ content: 'voice', format: 'pdf' });
  });

  it('rien ne part (refus, sortie illisible, hors sujet) : aucun besoin', () => {
    expect(judgeGuide(output({ kind: 'out_of_scope' }, NEED), free)).not.toHaveProperty('need');
    expect(judgeGuide(output({ ...SAY, offer: 'pro' }, NEED), free)).not.toHaveProperty('need');
  });
});

describe('écriture au carnet', () => {
  const say: GuideReply = { kind: 'say', say: 'x', offer: 'galaxy', app: 'none' };

  it('le besoin que le carnet porte déjà n’est pas réécrit', () => {
    expect(noteOf(say, { app: 'guitarconvert', format: 'pdf' }, { need: { app: 'guitarconvert', format: 'guitarpro' } })).toEqual({ need: { format: 'pdf' }, offer: 'galaxy' });
  });

  it('une route se note sans sa phrase ni sa source ; une offre none ne se note pas', () => {
    const route: GuideReply = { kind: 'route', say: 'x', route: { app: 'pianoconvert', source: 'youtube', mode: 'arrangement', difficulty: 'simplified' } };
    expect(noteOf(route)).toEqual({ need: {}, route: { app: 'pianoconvert', mode: 'arrangement', difficulty: 'simplified' } });
    expect(noteOf({ ...say, offer: 'none' })).toEqual({ need: {} });
  });
});

describe('guide appelé, avec carnet', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;

  it('écrit ce que le tour apporte, sous le compte et à l’heure du tour', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValue(output({ ...SAY, offer: 'galaxy' }, NEED));
    await guide(all, { plan: 'free', request: 'x', notes: { need: { app: 'guitarconvert' } } }, base, 0);
    expect(notes.record).toHaveBeenCalledWith('u1', { need: { content: 'band', format: 'guitarpro' }, offer: 'galaxy' }, NOW);
  });

  it('rien de neuf : le carnet existant est seulement prolongé ; sans carnet, aucune écriture', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValue(output(SAY, NEED));
    await guide(all, { plan: 'free', request: 'x', notes: { need: { app: 'guitarconvert', content: 'band', format: 'guitarpro' } } }, base, 0);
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

describe('relance par le carnet', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;
  const NOTES = { need: { app: 'pianoconvert', content: 'solo', format: 'pdf' } } as const;
  const ASK = { kind: 'ask', question: 'format', choices: ['pdf', 'midi'] };
  const SAME = { instrument_app: 'pianoconvert', content: 'solo', format: 'pdf' };
  const asked: GuideReply = { kind: 'ask', question: 'format', choices: ['pdf', 'midi'] };
  const turn = { plan: 'galaxy', request: 'comme la dernière fois', notes: NOTES } as const;

  it('la question à laquelle le carnet répond, sans contradiction du modèle, se relance avec les réponses du carnet', () => {
    expect(notedAnswers({ reply: asked, need: { app: 'pianoconvert', content: 'solo', format: 'pdf' } }, NOTES)).toEqual({ content: 'solo', format: 'pdf' });
    expect(notedAnswers({ reply: asked, need: { app: 'pianoconvert', content: 'solo' } }, NOTES)).toEqual({ content: 'solo', format: 'pdf' });
    expect(notedAnswers({ reply: { kind: 'ask', question: 'content', choices: ['solo', 'band'] }, need: { format: 'pdf' } }, NOTES)).toEqual({ content: 'solo', format: 'pdf' });
    expect(notedAnswers({ reply: asked }, NOTES, { level: 'simplified' })).toEqual({ level: 'simplified', content: 'solo', format: 'pdf' });
    expect(notedAnswers({ reply: asked, need: { format: 'pdf' } }, NOTES, { content: 'solo' })).toEqual({ content: 'solo', format: 'pdf' });
  });

  it('pas de relance : le modèle contredit le carnet, le carnet ne répond pas, la question est répondue, ou ce n’est pas une question', () => {
    expect(notedAnswers({ reply: asked, need: { content: 'band' } }, NOTES)).toBeNull();
    expect(notedAnswers({ reply: asked, need: { app: 'bandconvert' } }, NOTES)).toBeNull();
    expect(notedAnswers({ reply: asked, need: { format: 'midi' } }, NOTES)).toBeNull();
    expect(notedAnswers({ reply: asked, need: { content: 'solo' } }, { need: { content: 'solo' } })).toBeNull();
    expect(notedAnswers({ reply: asked }, null)).toBeNull();
    expect(notedAnswers({ reply: { kind: 'ask', question: 'level', choices: ['simplified', 'complete'] } }, NOTES)).toBeNull();
    expect(notedAnswers({ reply: asked }, NOTES, { format: 'midi' })).toBeNull();
    expect(notedAnswers({ reply: asked }, NOTES, { content: 'band' })).toBeNull();
    expect(notedAnswers({ reply: { kind: 'say', say: 'x', offer: 'none', app: 'none' } }, NOTES)).toBeNull();
    expect(notedAnswers({ reply: null }, NOTES)).toBeNull();
  });

  it('relancé : la route part, un seul tour au journal, usage et coût des deux appels additionnés', async () => {
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(output(ASK, SAME)).mockResolvedValueOnce({ ...output(ROUTE, SAME), fallbackKey: true });
    expect(await guide(all, turn, base, 0)).toMatchObject({ kind: 'route', route: { app: 'pianoconvert' } });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0]?.[0].turn).not.toContain('<answers>');
    expect(complete.mock.calls[1]?.[0].turn).toContain('<answers>\nformat: pdf\ncontent: solo\n</answers>');
    expect(journal.record).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({
      code: 'route:pianoconvert/arrangement/youtube/simplified',
      notesRetry: 'ask:format=pdf,midi',
      usage: { input: 1200, cacheRead: 4600, cacheWrite: 0, output: 300 },
      costUsd: costUsd('claude-haiku-5-5', usage, usage),
      fallbackCostUsd: costUsd('claude-haiku-5-5', usage),
    }));
  });

  it('pas de relance sans accord du carnet : un seul appel, la question part', async () => {
    const { all, journal, complete } = deps();
    complete.mockResolvedValue(output(ASK, { instrument_app: 'bandconvert', content: 'band', format: 'midi' }));
    expect(await guide(all, { ...turn, request: 'cette fois avec tout le groupe' }, base, 0)).toMatchObject({ kind: 'ask' });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledWith(expect.not.objectContaining({ notesRetry: expect.anything() }));
  });

  it('la relance qui échoue ou ne sert rien laisse partir la question, et le journal le dit', async () => {
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(output(ASK, SAME)).mockRejectedValueOnce(new ProviderError('overloaded', 'req_2'));
    expect(await guide(all, turn, base, 0)).toEqual(asked);
    expect(journal.record).toHaveBeenCalledTimes(1);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'say', notesRetry: 'ask:format=pdf,midi', notesRetryError: 'overloaded', providerRequestId: 'req_2', usage, costUsd: costUsd('claude-haiku-5-5', usage) }));
    journal.record.mockClear();
    complete.mockResolvedValueOnce(output(ASK, SAME)).mockResolvedValueOnce({ calls: [], usage, text: 'oops' });
    expect(await guide(all, turn, base, 0)).toEqual(asked);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'say', notesRetry: 'ask:format=pdf,midi', costUsd: costUsd('claude-haiku-5-5', usage, usage) }));
  });

  it('la relance partage l’échéance du guide : budget restant transmis, pas de relance sous MIN_ATTEMPT_MS', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValueOnce(output(ASK, SAME)).mockResolvedValueOnce(output(ROUTE, SAME));
    await guide(all, turn, base, 0);
    expect(complete.mock.calls[0]?.[0].budgetMs).toBe(DEADLINE_MS - 250);
    expect(complete.mock.calls[1]?.[0].budgetMs).toBe(DEADLINE_MS - 500);
    const late = deps({ clock: vi.fn<() => number>().mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(DEADLINE_MS - MIN_ATTEMPT_MS + 1) });
    late.complete.mockResolvedValueOnce(output(ASK, SAME));
    expect(await guide(late.all, turn, base, 0)).toEqual(asked);
    expect(late.complete).toHaveBeenCalledTimes(1);
    expect(late.journal.record).toHaveBeenCalledWith(expect.objectContaining({ notesRetry: 'ask:format=pdf,midi', notesRetryError: 'deadline', costUsd: costUsd('claude-haiku-5-5', usage) }));
  });

  it('l’échéance du tour borne le guide : le temps de l’aiguilleur et de l’identité est déduit', async () => {
    const { all, complete } = deps();
    complete.mockResolvedValueOnce(output(ROUTE, SAME));
    await guide(all, turn, base, 250 - (TURN_DEADLINE_MS - 15_000));
    expect(complete.mock.calls[0]?.[0].budgetMs).toBe(15_000 - 250);
    const spent = deps();
    expect(await guide(spent.all, turn, base, 250 - TURN_DEADLINE_MS)).toBe('unavailable');
    expect(spent.complete).not.toHaveBeenCalled();
    expect(spent.journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: 'deadline', usage: null, costUsd: 0 }));
  });

  it('le carnet s’écrit pour la réponse gardée', async () => {
    const { all, notes, complete } = deps();
    complete.mockResolvedValueOnce(output(ASK, SAME)).mockResolvedValueOnce(output(ROUTE, SAME));
    await guide(all, turn, base, 0);
    expect(notes.record).toHaveBeenCalledTimes(1);
    expect(notes.record).toHaveBeenCalledWith('u1', { need: {}, route: { app: 'pianoconvert', mode: 'arrangement', difficulty: 'simplified' } }, NOW);
  });
});
