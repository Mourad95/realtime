import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { body, deps } from '../test/service-deps';
import { anthropicClient, type FetchLike } from './anthropic';
import type { RollContextData } from './context/roll-context';
import { scoreEdit } from './service';

/**
 * L'Édition figée de bout en bout (spec 2026-11-10-chopy-analyse-musicale, lot 0a) : le corps exact envoyé à Anthropic
 * (empreinte et taille), la réponse au client, chaque appel au compteur et au journal, dans l'ordre. Le découpage en
 * profils (`pipeline.ts`) et les profils suivants ne doivent rien y changer : un écart ici est un changement de
 * comportement de l'Édition, qui repasse par ses bancs.
 */

const golden = JSON.parse(readFileSync(path.join(__dirname, '../test/fixtures/context/roll-golden.json'), 'utf8')) as { data: RollContextData }[];
const rollContext = golden.find(({ data }) => data.tracks.length > 1)!.data;
const roll = (over: Record<string, unknown> = {}) => body({ catalogVersion: '27867157', partKinds: [], context: rollContext, request: 'baisse la piste 2', ...over });

type Call = { name: string; input: unknown };
const usage = { input_tokens: 600, cache_read_input_tokens: 2300, cache_creation_input_tokens: 10, output_tokens: 150 };
const replyOf = (calls: Call[]) =>
  new Response(JSON.stringify({ content: calls.map((call, index) => ({ type: 'tool_use', id: `t${index}`, ...call })), usage, stop_reason: 'tool_use' }), { status: 200 });

/** Le scénario rejoué avec le vrai client HTTP : les réponses du fournisseur, dans l'ordre. */
async function replay(sent: unknown, responses: Response[], tweak: (doubles: ReturnType<typeof deps>) => void = () => undefined) {
  const bodies: string[] = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    bodies.push(init.body as string);
    return responses[bodies.length - 1]!;
  };
  const doubles = deps();
  tweak(doubles);
  const model = anthropicClient({ key: 'test', model: 'claude-haiku-5-5', fetch: fetchImpl, sleep: async () => undefined, clock: () => 0 });
  const outcome = await scoreEdit({ ...doubles.all, model }, sent, 'c');
  const calls = (mocks: Record<string, { mock: { calls: unknown[][] } }>) =>
    Object.fromEntries(Object.entries(mocks).flatMap(([name, fn]) => (fn.mock.calls.length > 0 ? [[name, fn.mock.calls]] : [])));
  return JSON.stringify(
    {
      requests: bodies.map((text) => ({ sha256: createHash('sha256').update(text).digest('hex'), length: text.length })),
      outcome,
      store: calls(doubles.store),
      journal: calls(doubles.journal),
      alert: (doubles.all.alert as unknown as { mock: { calls: unknown[][] } }).mock.calls,
    },
    null,
    2,
  );
}

const snapshot = (name: string) => path.join(__dirname, `../test/fixtures/edit-freeze/${name}.json`);

describe('Édition figée (corps Anthropic, réponse, quota, journal)', () => {
  it('partition : commandes rendues et retenues', async () => {
    await expect(await replay(body(), [replyOf([{ name: 'set_tempo', input: { params: { bpm: 90 } } }])])).toMatchFileSnapshot(snapshot('score-commands'));
  });

  it('piano roll : commandes rendues', async () => {
    await expect(await replay(roll(), [replyOf([{ name: 'delete', input: { target: { scope: 'track', track: 2 } } }])])).toMatchFileSnapshot(snapshot('roll-commands'));
  });

  it('clarify : place rendue', async () => {
    await expect(await replay(body(), [replyOf([{ name: 'clarify', input: { params: { missing: 'which_part' } } }])])).toMatchFileSnapshot(snapshot('score-clarify'));
  });

  it('refuse hors sujet : place rendue, infraction comptée', async () => {
    await expect(await replay(body(), [replyOf([{ name: 'refuse', input: { params: { reason: 'out_of_scope' } } }])])).toMatchFileSnapshot(snapshot('score-refuse'));
  });

  it('demande mixte rejouée une fois', async () => {
    const first = replyOf([
      { name: 'set_tempo', input: { params: { bpm: 90 } } },
      { name: 'refuse', input: { params: { reason: 'out_of_scope' } } },
    ]);
    await expect(await replay(body(), [first, replyOf([{ name: 'set_tempo', input: { params: { bpm: 90 } } }])])).toMatchFileSnapshot(snapshot('score-alone'));
  });

  it('nouvel essai d’une demande retenue, écriture imposée', async () => {
    const sent = body({ retry: { commands: [{ command: 'read_notes' }], error: 'notes_added_to_score_now_write_them' } });
    await expect(
      await replay(sent, [replyOf([{ name: 'write_notes', input: { params: { bars: [{ measure: 1, notes: 'C4/q' }] } } }])], ({ store }) => store.claimRetry.mockResolvedValue(true)),
    ).toMatchFileSnapshot(snapshot('score-retry'));
  });

  it('nouvel essai d’une demande retenue qui rend des commandes : rien n’est rendu', async () => {
    const sent = body({ retry: { commands: [{ command: 'set_tempo', params: { bpm: 900 } }], error: 'invalid_params' } });
    await expect(await replay(sent, [replyOf([{ name: 'set_tempo', input: { params: { bpm: 90 } } }])], ({ store }) => store.claimRetry.mockResolvedValue(true))).toMatchFileSnapshot(snapshot('score-retry-commands'));
  });

  it('erreur du fournisseur : 503, place rendue', async () => {
    await expect(await replay(body(), [new Response(JSON.stringify({ error: { type: 'invalid_request_error' } }), { status: 400 })])).toMatchFileSnapshot(snapshot('score-provider-error'));
  });

  it('forfait épuisé : 402 avant le modèle, refus journalisé', async () => {
    await expect(await replay(body(), [], ({ store }) => store.reserve.mockResolvedValue(null))).toMatchFileSnapshot(snapshot('score-quota-exceeded'));
  });
});
