import { describe, expect, it } from 'vitest';
import type { Completion } from '../anthropic';
import { deps, usage } from '../../test/service-deps';
import type { GuideAccount } from '../identity';
import { GUIDE_SCHEMA, guideInstructions } from './guide-prompt';
import { guide, judgeGuide, type JudgeContext } from './guide';

/** La langue de la demande (`lang`) et la conversation après la route : ce que le guide rend au-delà du questionnaire. */
const reply = (value: Record<string, unknown>, language?: unknown): Completion => ({ calls: [], usage, text: JSON.stringify({ ...(language === undefined ? {} : { language }), reply: value }) });
const saying = (say: string, offer = 'galaxy', app = 'none'): Completion => reply({ kind: 'say', say, offer, app }, 'French');
const UNSAID = { target: 'unknown', source: 'unknown', content: 'unknown', mode: 'unknown' };
const guiding = (said: Record<string, string> = {}): Completion =>
  ({ calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, ...said }, reply: { kind: 'guide' }, need: { instrument_app: 'unknown' } }) });
const SAY = 'Sans abonnement, chaque conversion est un extrait gratuit (sa durée est indiquée sur la page).';
const ACCOUNT: GuideAccount = { plan: 'galaxy', status: 'active', interval: 'year', billedBy: 'stripe', soloApp: null, cancelScheduled: false, periodEnd: '2027-03-01T00:00:00.000Z', pauseEligible: true };
const free: JudgeContext = { offerPlan: 'free' };

describe('langue de la demande', () => {
  const human: JudgeContext = { ...free, forms: true };
  const asking: JudgeContext = { ...free, forms: true, questionnaire: true };

  it('se nomme en tête de la sortie, avant la forme : le modèle la choisit avant d’écrire', () => {
    expect(Object.keys(GUIDE_SCHEMA.properties)[0]).toBe('language');
    expect(GUIDE_SCHEMA.required).toContain('language');
    expect(JSON.stringify(GUIDE_SCHEMA.properties.reply)).not.toContain('language');
  });

  it('part au front en code du HUB sur toutes les formes, textes fixes compris', () => {
    expect(judgeGuide(reply({ kind: 'say', say: SAY, offer: 'none', app: 'none' }, 'English'), free).reply).toMatchObject({ kind: 'say', lang: 'en' });
    expect(judgeGuide(reply({ kind: 'human' }, 'German'), human).reply).toEqual({ kind: 'human', lang: 'de' });
    expect(judgeGuide(reply({ kind: 'cancel' }, 'Italian'), { ...human, account: ACCOUNT }).reply).toMatchObject({ kind: 'cancel', lang: 'it' });
    expect(judgeGuide(reply({ kind: 'guide' }, 'Japanese'), asking).reply).toMatchObject({ kind: 'ask', lang: 'ja' });
    expect(judgeGuide(reply({ kind: 'guide' }, 'Brazilian Portuguese'), asking).reply).toMatchObject({ lang: 'pt' });
  });

  it('distingue le chinois traditionnel, et garde zh-Hant quand l’écran l’est et que le modèle dit seulement « Chinese »', () => {
    expect(judgeGuide(reply({ kind: 'human' }, 'Traditional Chinese'), human).reply).toMatchObject({ lang: 'zh-Hant' });
    expect(judgeGuide(reply({ kind: 'human' }, 'Chinese'), human).reply).toMatchObject({ lang: 'zh' });
    expect(judgeGuide(reply({ kind: 'human' }, 'Chinese'), { ...human, screen: 'zh-Hant' }).reply).toMatchObject({ lang: 'zh-Hant' });
    expect(judgeGuide(reply({ kind: 'human' }, 'Simplified Chinese'), { ...human, screen: 'zh-Hant' }).reply).toMatchObject({ lang: 'zh' });
  });

  it('ne rend aucune langue que le HUB ne sert pas, ni illisible, sans perdre la réponse', () => {
    for (const language of ['Klingon', 42, '', undefined]) {
      const judged = judgeGuide(reply({ kind: 'human' }, language), human).reply;
      expect(judged).toEqual({ kind: 'human' });
    }
  });
});

describe('après la route : la conversation continue', () => {
  const base = { requestId: 'r', turnId: 't', userId: 'u1', request: 'x', capability: 'score.route', promptVersion: 'p', catalogVersion: 'c' } as never;
  /** Le questionnaire est au bout : PianoConvert, YouTube, piano avec d'autres instruments, extraction. */
  const ROUTED = { target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'extraction' } as const;
  const routed: JudgeContext = { ...free, forms: true, questionnaire: true, answers: ROUTED };
  const QUESTION = 'les 30 premières secondes ont été transcrites, comment faire le reste ? j’ai payé l’abonnement';

  it('une question qui ne change aucune réponse ne redonne pas la même route', () => {
    expect(judgeGuide(guiding({ target: 'pianoconvert' }), routed)).toMatchObject({ reply: null, fields: { result: 'invalid', code: 'route_repeated' } });
    expect(judgeGuide(guiding(), routed).fields.code).toBe('route_repeated');
  });

  it('une valeur dite pour une question que la route ne pose pas ne la redonne pas non plus', () => {
    const band: JudgeContext = { ...routed, answers: { target: 'bandconvert', source: 'youtube' } };
    expect(judgeGuide(guiding({ target: 'bandconvert', content: 'mixed' }), band).fields.code).toBe('route_repeated');
    const score: JudgeContext = { ...routed, answers: { target: 'scoreconvert' } };
    expect(judgeGuide(guiding({ source: 'file' }), score).fields.code).toBe('route_repeated');
  });

  it('une réponse gardée que la route ne lit plus, remplacée, ne la redonne pas non plus', () => {
    const score: JudgeContext = { ...routed, answers: { target: 'scoreconvert', source: 'youtube' } };
    expect(judgeGuide(guiding({ source: 'file' }), score).fields.code).toBe('route_repeated');
    const band: JudgeContext = { ...routed, answers: { target: 'bandconvert', source: 'youtube', content: 'mixed' } };
    expect(judgeGuide(guiding({ content: 'alone' }), band).fields.code).toBe('route_repeated');
  });

  it('une réponse remplacée reste guidée même à route égale : les réponses suivent ce que dit l’utilisateur', () => {
    expect(judgeGuide(guiding({ source: 'tiktok' }), routed).reply).toMatchObject({ kind: 'route', slots: { source: 'tiktok' } });
    const arranged: JudgeContext = { ...routed, answers: { ...ROUTED, mode: 'arrangement' } };
    const absent = judgeGuide(guiding({ content: 'absent' }), arranged).reply;
    expect(absent).toMatchObject({ kind: 'route', slots: { content: 'absent' } });
    expect(absent).not.toHaveProperty('slots.mode');
  });

  it('une réponse simple qui remplace une réponse à route égale passe au questionnaire', () => {
    const tiktok: Completion = { calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, ...ROUTED, source: 'tiktok' }, reply: { kind: 'say', say: SAY, offer: 'none', app: 'none' } }) };
    expect(judgeGuide(tiktok, routed).reply).toMatchObject({ kind: 'route', slots: { source: 'tiktok' } });
  });

  it('une réponse simple reste une réponse simple quand la demande ne dit rien de neuf', () => {
    const repeat: Completion = { calls: [], usage, text: JSON.stringify({ said: { ...UNSAID, ...ROUTED }, reply: { kind: 'say', say: SAY, offer: 'none', app: 'none' } }) };
    expect(judgeGuide(repeat, routed).reply).toMatchObject({ kind: 'say', say: SAY });
  });

  it('une réponse qui change reste guidée : autre instrument, ou réponse contestée', () => {
    expect(judgeGuide(guiding({ target: 'guitarconvert' }), routed).reply).toMatchObject({ kind: 'ask', slots: { target: 'guitarconvert' } });
    expect(judgeGuide(guiding({ target: 'reset' }), routed).reply).toMatchObject({ kind: 'ask', question: 'target' });
  });

  it('le guide redemande une réponse simple, sans la forme guide, et la rend', async () => {
    const { all, journal, complete } = deps();
    complete.mockResolvedValueOnce(guiding()).mockResolvedValueOnce(saying(SAY, 'none'));
    const out = await guide(all, { plan: 'galaxy', request: QUESTION, questionnaire: true, answers: ROUTED }, base, 0);
    expect(out).toMatchObject({ kind: 'say', say: SAY });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1]![0].turn).toContain('The guide form is not available this turn');
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'invalid', code: 'route_repeated' }));
  });

  it('les consignes disent de répondre, pas de reguider, quand les réponses mènent déjà à une conversion', () => {
    expect(guideInstructions()).toContain('never guide again with the same answers');
  });
});
