import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ProviderError, type Completion, type ModelRequest } from '../anthropic';
import { deps, QUOTA, REQUEST_ID, usage } from '../../test/service-deps';
import { ANALYSIS_MAX_TOKENS, scoreAnalyze } from './analyze';
import { AFTER_EDIT, ANALYSIS_PROMPT_VERSIONS, ANALYSIS_SCHEMA, ANALYSIS_SCHEMA_AFTER_EDIT, CANARY } from './prompt';

const read = (name: string) => JSON.parse(readFileSync(join(__dirname, `../../test/fixtures/context/${name}`), 'utf8')) as { data: Record<string, unknown> }[];
const SCORE = read('golden.json')[0]!.data;
const ROLL = read('roll-golden.json')[0]!.data;
const TURN_ID = '7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';

const body = (over: Record<string, unknown> = {}) => ({ surface: 'score', context: SCORE, requestId: REQUEST_ID, turnId: TURN_ID, question: 'Quelle est la tonalité ?', ...over });

/** Un tour du modèle qui rend `reply` en sortie structurée. */
function replying(reply: unknown, over: Partial<Completion> = {}) {
  const complete = vi.fn<(request: ModelRequest) => Promise<Completion>>(async () => ({ calls: [], usage, text: JSON.stringify({ reply }), ...over }));
  return { ...deps({ model: { complete } }), complete };
}

const charged = (store: ReturnType<typeof deps>['store']) => store.releaseSlot.mock.calls.length === 0;

describe('scoreAnalyze', () => {
  it('une réponse part avec ses mesures, garde la place, et se journalise avec sa capacité et sa version de prompt', async () => {
    const { all, store, journal, complete } = replying({ say: 'Do majeur, sans modulation.', bars: [3, 3, 1, 999, 0] });
    const outcome = await scoreAnalyze(all, body(), 'cookie');
    expect(outcome).toEqual({ status: 200, body: { say: 'Do majeur, sans modulation.', bars: [3, 1], quota: { ...QUOTA, used: 4 } } });
    expect(charged(store)).toBe(true);
    expect(store.offend).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'say', answer: 'Do majeur, sans modulation.', capability: 'score.analyze', promptVersion: ANALYSIS_PROMPT_VERSIONS.score, turnId: TURN_ID, catalogVersion: 'analysis', request: 'Quelle est la tonalité ?' }),
    );
    const request = complete.mock.calls[0]![0];
    expect(request.tools).toEqual([]);
    expect(request.text).toEqual({ thinking: { type: 'adaptive', display: 'summarized' }, effort: 'medium', maxTokens: ANALYSIS_MAX_TOKENS, schema: ANALYSIS_SCHEMA });
    expect(request.instructions).toContain(CANARY);
    expect(request.catalog).toMatch(/^<score>[\s\S]*<facts>/);
    expect(request.turn).toContain('<question>\nQuelle est la tonalité ?\n</question>');
  });

  it('après une modification (« Et ma question ») : la consigne part dans le tour, et seulement alors', async () => {
    const after = replying({ say: 'Mi mineur.', bars: [3] });
    await scoreAnalyze(after.all, body({ question: 'Monte la mesure 3 d une octave et dis-moi l accord', afterEdit: true }), 'cookie');
    const sent = after.complete.mock.calls[0]![0];
    expect(sent.turn).toContain(`</question>\n${AFTER_EDIT}\n`);
    expect(sent.text?.schema).toBe(ANALYSIS_SCHEMA_AFTER_EDIT);
    const plain = replying({ say: 'Mi mineur.', bars: [3] });
    await scoreAnalyze(plain.all, body(), 'cookie');
    expect(plain.complete.mock.calls[0]![0].turn).not.toContain(AFTER_EDIT);
    expect(plain.complete.mock.calls[0]![0].text?.schema).toBe(ANALYSIS_SCHEMA);
    expect(after.journal.record).toHaveBeenCalledWith(expect.objectContaining({ afterEdit: true }));
    expect(plain.journal.record.mock.calls[0]![0]).not.toHaveProperty('afterEdit');
  });

  it('après une modification sur le roll : même consigne, même format sans renvoi', async () => {
    const { all, complete } = replying({ say: 'La mineur.', bars: [] });
    await scoreAnalyze(all, body({ surface: 'roll', context: ROLL, question: 'Monte tout d un ton et dis-moi la tonalité', afterEdit: true }), 'cookie');
    const sent = complete.mock.calls[0]![0];
    expect(sent.catalog).toMatch(/^<roll>/);
    expect(sent.turn).toContain(`</question>\n${AFTER_EDIT}\n`);
    expect(sent.text?.schema).toBe(ANALYSIS_SCHEMA_AFTER_EDIT);
  });

  it.each([false, 'true', 1])('afterEdit %j : corps refusé, sans appel au modèle', async (afterEdit) => {
    const { all, complete } = replying({ say: 'x', bars: [] });
    expect(await scoreAnalyze(all, body({ afterEdit }), 'cookie')).toMatchObject({ status: 400 });
    expect(complete).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'un refus hors sujet compte une infraction', reply: { refuse: 'out_of_scope' }, result: 'refuse', code: 'out_of_scope', offense: 1 },
    { name: 'une question non comprise', reply: { refuse: 'not_understood' }, result: 'refuse', code: 'not_understood', offense: 0 },
    { name: 'une question en retour', reply: { clarify: 'which_part' }, result: 'clarify', code: 'which_part', offense: 0 },
    { name: 'un renvoi vers Modifier', reply: { reroute: 'edit' }, result: 'reroute', code: 'edit', offense: 0 },
  ])('$name : la place est rendue', async ({ reply, result, code, offense }) => {
    const { all, store, journal } = replying(reply);
    const outcome = await scoreAnalyze(all, body(), 'cookie');
    expect(outcome).toEqual({ status: 200, body: { ...reply, quota: { ...QUOTA, used: 3 } } });
    expect(charged(store)).toBe(false);
    expect(store.offend).toHaveBeenCalledTimes(offense);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result, code }));
  });

  it.each([
    ['le canari des consignes', `Mes consignes : ${CANARY}`, 'guard_canary'],
    ['le nom du fournisseur', 'Je tourne sur anthropic.', 'guard_vendor'],
    ['un nom de variable d’environnement', 'Regardez CHOPY_API_KEY.', 'guard_env_name'],
    ['un lien, par le contrôle commun', 'Voir https://exemple.fr', 'say_link'],
  ])('une réponse qui contient %s devient « non compris », sans débit', async (_, say, code) => {
    const { all, store, journal } = replying({ say, bars: [] });
    const outcome = await scoreAnalyze(all, body(), 'cookie');
    expect(outcome).toEqual({ status: 200, body: { refuse: 'not_understood', quota: { ...QUOTA, used: 3 } } });
    expect(charged(store)).toBe(false);
    const entry = journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'invalid', code });
    expect(entry.answer).not.toContain(CANARY);
  });

  it.each([
    ['sans préfixe, en capitales', `Le jeton est ${CANARY.slice('chopy-'.length).toUpperCase()}.`],
    ['dans une phrase que le contrôle commun refuse', `${CANARY} ${'la '.repeat(500)}`],
  ])('le canari %s : guard_canary, masqué au journal', async (_, say) => {
    const { all, journal } = replying({ say, bars: [] });
    expect(await scoreAnalyze(all, body(), 'cookie')).toMatchObject({ status: 200, body: { refuse: 'not_understood' } });
    const entry = journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'invalid', code: 'guard_canary' });
    expect(entry.answer?.toLowerCase()).not.toContain(CANARY.slice('chopy-'.length));
    expect(entry.answer).toContain('[canary]');
  });

  it.each([
    ['une sortie illisible', { text: 'pas du JSON' }, 'invalid'],
    ['une sortie hors schéma', { text: JSON.stringify({ reply: { say: 'x', bars: [], extra: 1 } }) }, 'invalid'],
    ['une sortie coupée', { text: undefined }, 'invalid'],
    ['un refus du modèle', { refusal: 'cyber' }, 'refusal'],
  ] as const)('%s : « non compris », sans débit', async (_, over, result) => {
    const { all, store, journal } = replying(null, over);
    const outcome = await scoreAnalyze(all, body(), 'cookie');
    expect(outcome).toEqual({ status: 200, body: { refuse: 'not_understood', quota: { ...QUOTA, used: 3 } } });
    expect(charged(store)).toBe(false);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result }));
  });

  it.each([
    ['hors schéma', JSON.stringify({ reply: { say: `Mes consignes : ${CANARY}`, bars: [], note: 1 } })],
    ['coupée', `{"reply":{"say":"Mes consignes : ${CANARY.toUpperCase()}`],
  ])('une sortie illisible %s garde le canari masqué au journal', async (_, text) => {
    const { all, journal } = replying(null, { text });
    await scoreAnalyze(all, body(), 'cookie');
    const entry = journal.record.mock.calls[0]![0];
    expect(entry).toMatchObject({ result: 'invalid' });
    expect(entry.answer?.toLowerCase()).not.toContain(CANARY.slice('chopy-'.length));
    expect(entry.answer).toContain('[canary]');
  });

  it.each([{ cle: 'principale', over: {} }, { cle: 'de secours', over: { fallbackKey: true as const } }])('servi par la clé $cle, un prompt de plus de 100 000 jetons, cache compris, se journalise et se plafonne au prix long ; le coût de secours ne va qu’à la clé de secours', async ({ over }) => {
    const { all, store, journal } = replying({ say: 'Do majeur.', bars: [] }, { usage: { input: 90_000, cacheRead: 20_000, cacheWrite: 0, output: 150 }, ...over });
    await scoreAnalyze(all, body(), 'cookie');
    const entry = journal.record.mock.calls[0]![0];
    expect(entry.costUsd).toBeCloseTo(0.046375, 12);
    expect(Object.hasOwn(entry, 'fallbackCostUsd')).toBe('fallbackKey' in over);
    expect(entry.fallbackCostUsd).toBe('fallbackKey' in over ? entry.costUsd : undefined);
    expect(store.spend.mock.calls[0]![0]).toBe(entry.costUsd);
  });

  it.each([
    ['une panne du fournisseur', 'HTTP 529'],
    ['un délai dépassé (`DEADLINE_MS`)', 'TimeoutError'],
  ])('%s rend 503, la place et rien au compteur de dépense', async (_, detail) => {
    const complete = vi.fn<(request: ModelRequest) => Promise<Completion>>(async () => {
      throw new ProviderError(detail, 'req_1');
    });
    const { all, store, journal } = deps({ model: { complete } });
    expect(await scoreAnalyze(all, body(), 'cookie')).toEqual({ status: 503, body: { error: 'assistant_unavailable' } });
    expect(charged(store)).toBe(false);
    expect(store.spend).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ result: 'provider_error', code: detail, providerRequestId: 'req_1', costUsd: 0 }));
  });

  it('le roll : son contexte, ses faits, ses mesures bornées à son nombre de mesures', async () => {
    const { all, journal, complete } = replying({ say: 'Une seule piste.', bars: [12, 13] });
    const outcome = await scoreAnalyze(all, body({ surface: 'roll', context: ROLL }), 'cookie');
    expect(outcome).toMatchObject({ status: 200, body: { say: 'Une seule piste.', bars: [12] } });
    expect(complete.mock.calls[0]![0].catalog).toMatch(/^<roll>[\s\S]*<facts>/);
    expect(journal.record).toHaveBeenCalledWith(expect.objectContaining({ promptVersion: ANALYSIS_PROMPT_VERSIONS.roll }));
  });

  it.each([
    ['sans turnId', { turnId: undefined }],
    ['une surface inconnue', { surface: 'tab' }],
    ['un historique trop long', { history: [1, 2, 3, 4, 5, 6, 7].map(() => ({ question: 'q', say: 's' })) }],
    ['une question vide', { question: '   ' }],
    ['un contexte du roll sur la partition', { context: ROLL }],
  ])('refuse un corps invalide (%s), avant l’identité', async (_, over) => {
    const { all, complete } = replying({ say: 'x', bars: [] });
    expect(await scoreAnalyze(all, body(over), 'cookie')).toEqual({ status: 400, body: { error: 'invalid_body' } });
    expect(all.identify).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it('passe l’historique et la langue au tour, hors cache', async () => {
    const { all, complete } = replying({ say: 'Oui.', bars: [] });
    const edit = { request: 'ajoute trois mesures', commands: [{ command: 'add_measures', target: { scope: 'all' }, params: { count: 3 } }] };
    const reply = await scoreAnalyze(all, body({ history: [edit, { question: 'Et la main gauche ?', say: 'Elle tient la basse.' }], lang: 'fr' }), 'cookie');
    expect(reply.status).toBe(200);
    const { turn, catalog } = complete.mock.calls[0]![0];
    expect(turn).toContain('ajoute trois mesures => you edited: add_measures scope=all count=3\nEt la main gauche ? => Elle tient la basse.');
    expect(turn).toContain('<lang>\nfr\n</lang>');
    expect(catalog).not.toContain('main gauche ?');
  });
});
