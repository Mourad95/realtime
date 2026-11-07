import { describe, expect, it, vi } from 'vitest';
import { IDENTITY_TIMEOUT_MS } from './identity';
import { anthropicClient, API_VERSION, DEADLINE_MS, costUsd, MAX_TOKENS, MESSAGES_URL, ProviderError, type FetchLike, type ModelRequest } from './anthropic';

const request: ModelRequest = {
  instructions: 'consignes',
  catalog: 'catalogue',
  tools: [{ name: 'set_tempo', description: 'Tempo', input_schema: { type: 'object', properties: {} } }],
  turn: '<request>\ntempo 90\n</request>',
};

const ok = {
  content: [
    { type: 'text', text: 'ok' },
    { type: 'tool_use', id: 't1', name: 'set_tempo', input: { params: { bpm: 90 } } },
  ],
  usage: { input_tokens: 600, cache_read_input_tokens: 2300, cache_creation_input_tokens: 10, output_tokens: 150 },
};

const reply = (status: number, json: unknown = {}) => new Response(JSON.stringify(json), { status });

function fake(...responses: (Response | Error)[]) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    sent.push({ url, init });
    const next = responses[sent.length - 1]!;
    if (next instanceof Error) throw next;
    return next;
  };
  return { sent, fetchImpl, sleep: vi.fn<(ms: number) => Promise<void>>(async () => undefined) };
}

describe('anthropicClient', () => {
  it('laisse de quoi écrire 126 mesures d’une portée : 65 jetons par mesure, relevé du 2026-11-07', () => {
    expect(MAX_TOKENS).toBeGreaterThanOrEqual(126 * 65);
  });

  it('un outil imposé remplace le choix libre, sans toucher au reste du corps', async () => {
    const http = fake(reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, forcedTool: 'write_notes' });
    const { init } = http.sent[0]!;
    expect(JSON.parse(init.body as string)).toMatchObject({ tool_choice: { type: 'tool', name: 'write_notes' }, tools: request.tools });
  });

  it('envoie le corps mesuré au banc et rend appels et usage', async () => {
    const http = fake(reply(200, ok));
    const completion = await anthropicClient({ key: 'k', model: 'claude-haiku-5-5', fetch: http.fetchImpl, sleep: http.sleep }).complete(request);
    const [{ url, init }] = http.sent as [{ url: string; init: RequestInit }];
    expect(url).toBe(MESSAGES_URL);
    expect(init.headers).toEqual({ 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': API_VERSION });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: MAX_TOKENS,
      system: [
        { type: 'text', text: 'consignes' },
        { type: 'text', text: 'catalogue', cache_control: { type: 'ephemeral' } },
      ],
      tools: request.tools,
      tool_choice: { type: 'any' },
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: request.turn }],
    });
    expect(completion).toEqual({ calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } } }], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 } });
  });

  it('un usage sans champs de cache compte zéro', async () => {
    const http = fake(reply(200, { content: [], usage: { input_tokens: 5, output_tokens: 1 } }));
    const completion = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl }).complete(request);
    expect(completion).toEqual({ calls: [], usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 1 } });
  });

  it('surcharge : un seul nouvel essai, puis échec du fournisseur avec le statut', async () => {
    const retried = fake(reply(529), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: retried.fetchImpl, sleep: retried.sleep }).complete(request);
    expect(retried.sent).toHaveLength(2);
    expect(retried.sleep).toHaveBeenCalledOnce();

    const busy = fake(reply(503), reply(429));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: busy.fetchImpl, sleep: busy.sleep }).complete(request)).rejects.toThrow(new ProviderError('HTTP 429'));
  });

  it('sortie coupée par max_tokens : aucun appel rendu, l’usage reste compté', async () => {
    const http = fake(reply(200, { ...ok, stop_reason: 'max_tokens' }));
    const completion = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl }).complete(request);
    expect(completion).toEqual({ calls: [], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 } });
  });

  it('le corps d’une réponse en échec est libéré avant le nouvel essai et avant l’échec', async () => {
    const cancelled: number[] = [];
    const stream = (status: number) => new Response(new ReadableStream({ cancel: () => void cancelled.push(status) }), { status });
    const http = fake(stream(529), stream(400));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete(request)).rejects.toThrow('fournisseur : HTTP 400');
    expect(cancelled).toEqual([529, 400]);
  });

  it('une requête refusée ne se rejoue pas ; une erreur réseau rend son nom, jamais la clé', async () => {
    const bad = fake(reply(400, { error: 'schema' }));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: bad.fetchImpl }).complete(request)).rejects.toThrow('fournisseur : HTTP 400');
    expect(bad.sent).toHaveLength(1);

    const down = fake(Object.assign(new Error('x'), { name: 'TimeoutError' }));
    await expect(anthropicClient({ key: 'secret', model: 'm', fetch: down.fetchImpl }).complete(request)).rejects.toMatchObject({ detail: 'TimeoutError' });
  });
});

describe('costUsd', () => {
  it('une réponse 200 illisible : échec du fournisseur, sans le corps', async () => {
    const http = fake(new Response('<html>proxy</html>', { status: 200 }));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl }).complete(request)).rejects.toEqual(new ProviderError('réponse illisible'));
    const odd = fake(reply(200, { content: 'x' }));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: odd.fetchImpl }).complete(request)).rejects.toEqual(new ProviderError('réponse illisible'));
  });

  it('le tour tient sous le délai du navigateur, identité comprise', () => {
    expect(IDENTITY_TIMEOUT_MS + DEADLINE_MS).toBeLessThanOrEqual(33_000);
  });

  it('somme les quatre postes au prix Haiku', () => {
    expect(costUsd('claude-haiku-5-5', { input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 })).toBeCloseTo(0.735, 10);
  });

  it('refuse un modèle sans prix', () => {
    expect(() => costUsd('inconnu', { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })).toThrow('prix inconnu');
  });
});
