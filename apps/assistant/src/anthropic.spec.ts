import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDENTITY_TIMEOUT_MS } from './identity';
import { anthropicClient, API_VERSION, countBody, DEADLINE_MS, WRITE_DEADLINE_MS, costUsd, LONG_PROMPT_TOKENS, MAX_TOKENS, MESSAGES_URL, MIN_ATTEMPT_MS, prefixOf, ProviderError, type FetchLike, type ModelRequest } from './anthropic';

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
  stop_reason: 'tool_use',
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

// Un spy sur un global (AbortSignal.timeout) restauré même si une assertion échoue avant la fin du test.
afterEach(() => {
  vi.restoreAllMocks();
});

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

  it('sous réflexion : outil libre et réflexion adaptative, un outil imposé ignoré (variante R du banc)', async () => {
    const http = fake(reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, reasoning: true, effort: 'low', forcedTool: 'write_notes' });
    const sent = JSON.parse(http.sent[0]!.init.body as string);
    expect(sent).toMatchObject({ tool_choice: { type: 'auto' }, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
  });

  it('sous réflexion, le tour de suite reste forcé en any et renvoie les blocs de réflexion tels quels', async () => {
    const thought = { content: [{ type: 'thinking', thinking: 'la demande…', signature: 'sig' }, ...ok.content] };
    const http = fake(reply(200, ok));
    const results = [{ type: 'tool_result' as const, tool_use_id: 't1', is_error: true as const, content: 'Not applied' }];
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, reasoning: true, followUp: { content: thought.content, results } });
    const sent = JSON.parse(http.sent[0]!.init.body as string);
    expect(sent).toMatchObject({ tool_choice: { type: 'any' }, thinking: { type: 'adaptive' } });
    expect(sent.messages[1]).toEqual({ role: 'assistant', content: thought.content });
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
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: request.turn }],
    });
    expect(completion).toEqual({ calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't1' }], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 }, content: ok.content });
  });

  it("un temps laissé fractionnaire, lu sur performance.now(), est arrondi à l'entier inférieur que demande AbortSignal.timeout", async () => {
    const http = fake(reply(200, ok));
    const results = [{ type: 'tool_result' as const, tool_use_id: 't1', is_error: true as const, content: 'Not applied' }];
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const completion = anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, followUp: { content: ok.content, results }, budgetMs: 28_683.629 });
    await expect(completion).resolves.toMatchObject({ calls: [{ name: 'set_tempo' }] });
    expect(timeout).toHaveBeenCalledWith(28_683);
  });

  it('un tour de suite renvoie le tour du modèle tel quel, puis ses appels en erreur, dans le temps laissé', async () => {
    const http = fake(reply(200, ok));
    const results = [{ type: 'tool_result' as const, tool_use_id: 't1', is_error: true as const, content: 'Not applied' }];
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, followUp: { content: ok.content, results }, budgetMs: 12_000 });
    expect(timeout).toHaveBeenCalledWith(12_000);
    expect(JSON.parse(http.sent[0]!.init.body as string).messages).toEqual([
      { role: 'user', content: request.turn },
      { role: 'assistant', content: ok.content },
      { role: 'user', content: results },
    ]);
  });

  it('un usage sans champs de cache compte zéro', async () => {
    const http = fake(reply(200, { content: [], usage: { input_tokens: 5, output_tokens: 1 } }));
    const completion = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl }).complete(request);
    // Sans arrêt sur `tool_use`, aucun tour de suite possible : le contenu ne sort pas.
    expect(completion).toEqual({ calls: [], usage: { input: 5, cacheRead: 0, cacheWrite: 0, output: 1 } });
  });

  it('surcharge : deux nouveaux essais, attente doublée, puis échec du fournisseur avec le dernier statut', async () => {
    const retried = fake(reply(529), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: retried.fetchImpl, sleep: retried.sleep }).complete(request);
    expect(retried.sent).toHaveLength(2);
    expect(retried.sleep.mock.calls).toEqual([[500]]);

    const busy = fake(reply(503), reply(500), reply(429));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: busy.fetchImpl, sleep: busy.sleep }).complete(request)).rejects.toThrow(new ProviderError('HTTP 429'));
    expect(busy.sent).toHaveLength(3);
    expect(busy.sleep.mock.calls).toEqual([[500], [1000]]);
  });

  it('429 : retry-after respecté ; un essai qui n’aurait plus 3 s avant l’échéance n’est pas tenté', async () => {
    const limited = (seconds: string) => new Response('{}', { status: 429, headers: { 'retry-after': seconds } });
    const waits = fake(limited('3'), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: waits.fetchImpl, sleep: waits.sleep, clock: () => 0 }).complete(request);
    expect(waits.sleep.mock.calls).toEqual([[3000]]);

    const noRoom = fake(limited(String((DEADLINE_MS - MIN_ATTEMPT_MS) / 1000 + 1)));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: noRoom.fetchImpl, sleep: noRoom.sleep, clock: () => 0 }).complete(request)).rejects.toThrow('fournisseur : HTTP 429');
    expect(noRoom.sent).toHaveLength(1);

    const lastRoom = fake(limited(String((DEADLINE_MS - MIN_ATTEMPT_MS) / 1000)), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: lastRoom.fetchImpl, sleep: lastRoom.sleep, clock: () => 0 }).complete(request);
    expect(lastRoom.sleep.mock.calls).toEqual([[DEADLINE_MS - MIN_ATTEMPT_MS]]);

    const tooLong = fake(limited(String(DEADLINE_MS / 1000)));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: tooLong.fetchImpl, sleep: tooLong.sleep, clock: () => 0 }).complete(request)).rejects.toThrow('fournisseur : HTTP 429');
    expect(tooLong.sent).toHaveLength(1);

    const illisible = fake(limited('demain'), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: illisible.fetchImpl, sleep: illisible.sleep }).complete(request);
    expect(illisible.sleep.mock.calls).toEqual([[500]]);
  });

  it('l’échéance compte le temps passé : un nouvel essai qui n’aurait plus sa marge n’est pas tenté', async () => {
    let now = 0;
    const late = fake(reply(529));
    const slow: FetchLike = async (url, init) => {
      now = DEADLINE_MS - MIN_ATTEMPT_MS;
      return late.fetchImpl(url, init);
    };
    const client = anthropicClient({ key: 'k', model: 'm', fetch: slow, sleep: late.sleep, clock: () => now });
    await expect(client.complete(request)).rejects.toThrow('fournisseur : HTTP 529');
    expect(late.sleep).not.toHaveBeenCalled();
  });

  it('des appels sans arrêt sur tool_use sont rendus, sans contenu : aucun tour de suite possible', async () => {
    const http = fake(reply(200, { ...ok, stop_reason: 'end_turn' }), reply(200, { content: ok.content, usage: ok.usage }));
    const client = anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl });
    for (const completion of [await client.complete(request), await client.complete(request)]) {
      expect(completion).toEqual({ calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't1' }], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 } });
    }
  });

  it('sortie coupée par max_tokens : aucun appel rendu, l’usage reste compté', async () => {
    const http = fake(reply(200, { ...ok, stop_reason: 'max_tokens' }));
    const completion = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl }).complete(request);
    expect(completion).toEqual({ calls: [], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 } });
  });

  it('refus du modèle : lu avant le contenu, aucun appel rendu, la catégorie gardée (null si absente)', async () => {
    const refused = fake(reply(200, { ...ok, stop_reason: 'refusal', stop_details: { category: 'cyber' } }), reply(200, { content: [], usage: ok.usage, stop_reason: 'refusal' }));
    const client = anthropicClient({ key: 'k', model: 'm', fetch: refused.fetchImpl });
    expect(await client.complete(request)).toEqual({ calls: [], usage: { input: 600, cacheRead: 2300, cacheWrite: 10, output: 150 }, refusal: 'cyber' });
    expect(await client.complete(request)).toMatchObject({ calls: [], refusal: null });
  });

  it('le corps d’une réponse rejouée est libéré avant le nouvel essai', async () => {
    const cancelled: number[] = [];
    const stream = (status: number) => new Response(new ReadableStream({ cancel: () => void cancelled.push(status) }), { status });
    const http = fake(stream(529), reply(400));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete(request)).rejects.toThrow('fournisseur : HTTP 400');
    expect(cancelled).toEqual([529]);
  });

  it('une requête refusée ne se rejoue pas et garde son request_id, borné à sa forme', async () => {
    const bad = fake(reply(400, { type: 'error', error: { type: 'invalid_request_error' }, request_id: 'req_011CSHoEeqs5C35K2UUqR7Fy' }));
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: bad.fetchImpl }).complete(request)).rejects.toMatchObject({ detail: 'HTTP 400', requestId: 'req_011CSHoEeqs5C35K2UUqR7Fy' });
    expect(bad.sent).toHaveLength(1);

    // Pas de clone : l'annulation d'une branche de `tee` attend l'autre.
    for (const odd of [() => reply(400, { request_id: 'req 1 <script>' }), () => new Response('<html>', { status: 502 })]) {
      const http = fake(odd(), odd(), odd());
      await expect(anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete(request)).rejects.toMatchObject({ requestId: undefined });
    }
  });

  it("crédits épuisés : marqués, sur le message documenté ou un 402, sans nouvel essai ni autre 400", async () => {
    const message = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
    const cases: [Response, boolean][] = [
      [reply(400, { type: 'error', error: { type: 'invalid_request_error', message } }), true],
      [reply(402, { type: 'error', error: { type: 'billing_error', message: 'billing' } }), true],
      [reply(400, { type: 'error', error: { type: 'invalid_request_error', message: 'prefill' } }), false],
      [reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), false],
    ];
    for (const [response, outOfCredits] of cases) {
      const http = fake(response);
      const error: unknown = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete(request).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).outOfCredits).toBe(outOfCredits);
      expect((error as ProviderError).message).not.toMatch(/credit balance/);
      expect(http.sent).toHaveLength(1);
    }
  });

  it('erreur réseau : rejouée sauf à l’échéance ; elle rend son nom, jamais la clé', async () => {
    const reset = fake(new TypeError('fetch failed'), reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: reset.fetchImpl, sleep: reset.sleep }).complete(request);
    expect(reset.sent).toHaveLength(2);

    const down = fake(Object.assign(new Error('x'), { name: 'TimeoutError' }));
    await expect(anthropicClient({ key: 'secret', model: 'm', fetch: down.fetchImpl, sleep: down.sleep }).complete(request)).rejects.toMatchObject({ detail: 'TimeoutError' });
    expect(down.sent).toHaveLength(1);

    let thrown = 0;
    const throwing: FetchLike = async () => {
      thrown++;
      throw 'coupé';
    };
    await expect(anthropicClient({ key: 'k', model: 'm', fetch: throwing, sleep: async () => undefined }).complete(request)).rejects.toMatchObject({ detail: 'Error' });
    expect(thrown).toBe(3);
  });
});

describe('coupures de cache des outils', () => {
  const tools = ['a', 'b', 'c', 'd'].map((name) => ({ name, description: name, input_schema: { type: 'object' as const, properties: {} } }));
  const sent = async (toolCuts?: readonly number[]) => {
    const http = fake(reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, tools, ...(toolCuts ? { toolCuts } : {}) });
    return JSON.parse(http.sent[0]!.init.body as string) as { tools: Record<string, unknown>[] };
  };

  it('pose un point de cache en fin de chaque tête, sans rien changer d’autre aux outils', async () => {
    const body = await sent([1, 3]);
    expect(body.tools.map((tool) => tool.cache_control ?? null)).toEqual([{ type: 'ephemeral' }, null, { type: 'ephemeral' }, null]);
    expect(body.tools.map(({ cache_control: _point, ...tool }) => tool)).toEqual(tools);
  });

  it('ignore une coupure vide ou au-delà du dernier outil : le dernier est déjà couvert par le point du catalogue', async () => {
    expect((await sent([0, 4, 9])).tools).toEqual(tools);
    expect((await sent()).tools).toEqual(tools);
  });

  it('jamais plus de quatre points de cache : au-delà de trois coupures, les plus profondes restent', async () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, description: name, input_schema: { type: 'object' as const, properties: {} } }));
    const http = fake(reply(200, ok));
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...request, tools: many, toolCuts: [1, 2, 3, 4, 5] });
    const sentBody = http.sent[0]!.init.body as string;
    const body = JSON.parse(sentBody) as { tools: Record<string, unknown>[] };
    expect(body.tools.map((tool) => (tool.cache_control ? 1 : 0))).toEqual([0, 0, 1, 1, 1, 0]);
    expect(sentBody.split('"cache_control"').length - 1).toBe(4);
  });

  it('l’empreinte du préfixe ne dépend pas des coupures : le contenu en cache est le même', () => {
    expect(prefixOf({ ...request, toolCuts: [1] })).toBe(prefixOf(request));
  });
});

describe('prefixOf', () => {
  it('ne dépend que des outils et du système : le tour de l’utilisateur ne change pas l’empreinte', () => {
    const digest = prefixOf(request);
    expect(digest).toMatch(/^[0-9a-f]{12}$/);
    expect(prefixOf({ ...request, turn: 'autre chose' })).toBe(digest);
    expect(prefixOf({ ...request, tools: [] })).not.toBe(digest);
    expect(prefixOf({ ...request, catalog: 'autre catalogue' })).not.toBe(digest);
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

  it('une relance d’écriture laisse 5 s aux écritures Mongo sous les 60 s du navigateur, identité comprise', () => {
    expect(IDENTITY_TIMEOUT_MS + WRITE_DEADLINE_MS).toBeLessThanOrEqual(55_000);
  });

  const atThreshold = { input: 40_000, cacheRead: 30_000, cacheWrite: 30_000, output: 1_000 };

  it('somme les quatre postes au prix Haiku, prompt de 100 000 jetons compris', () => {
    expect(atThreshold.input + atThreshold.cacheRead + atThreshold.cacheWrite).toBe(LONG_PROMPT_TOKENS);
    expect(costUsd('claude-haiku-5-5', atThreshold)).toBeCloseTo(0.00855, 12);
  });

  it('au-delà de 100 000 jetons de prompt, cache compris, toute la requête passe au prix long', () => {
    expect(costUsd('claude-haiku-5-5', { ...atThreshold, input: 40_001 })).toBeCloseTo(0.0427505, 12);
    expect(costUsd('claude-haiku-5-5', { ...atThreshold, cacheRead: 30_001 })).toBeGreaterThan(0.04);
  });

  it('chaque requête prend le palier de son propre prompt, jamais celui de leur somme', () => {
    const half = { input: 30_000, cacheRead: 30_000, cacheWrite: 0, output: 500 };
    expect(costUsd('claude-haiku-5-5', half, half)).toBeCloseTo(2 * costUsd('claude-haiku-5-5', half), 12);
    expect(costUsd('claude-haiku-5-5', half, half)).toBeCloseTo(0.0071, 12);
    expect(costUsd('claude-haiku-5-5')).toBe(0);
  });

  it('refuse un modèle sans prix', () => {
    expect(() => costUsd('inconnu', { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })).toThrow('prix inconnu');
  });
});

describe('mode texte (profil Analyse, aiguilleur)', () => {
  const text = { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'medium', maxTokens: 8000, schema: { type: 'object' } } as const;
  const analysis: ModelRequest = { instructions: 'consignes', catalog: '<score>…</score>', tools: [], turn: '<question>tonalité ?</question>', text };
  const written = {
    content: [
      { type: 'thinking', thinking: 'résumé du raisonnement', signature: 's' },
      { type: 'text', text: '{"say":' },
      { type: 'text', text: '"Sol majeur."}' },
    ],
    usage: { input_tokens: 40, cache_read_input_tokens: 5000, output_tokens: 300 },
    stop_reason: 'end_turn',
  };

  it('envoie raisonnement, effort, longueur et format du profil ; données en cache dans le message, sans outils', async () => {
    const http = fake(reply(200, written));
    await anthropicClient({ key: 'k', model: 'claude-haiku-5-5', fetch: http.fetchImpl, sleep: http.sleep }).complete(analysis);
    expect(JSON.parse(http.sent[0]!.init.body as string)).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 8000,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: { type: 'object' } } },
      system: [{ type: 'text', text: 'consignes' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '<score>…</score>', cache_control: { type: 'ephemeral' } },
            { type: 'text', text: '<question>tonalité ?</question>' },
          ],
        },
      ],
    });
  });

  it('rend le texte écrit, sans le résumé du raisonnement', async () => {
    const http = fake(reply(200, written));
    const completion = await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete(analysis);
    expect(completion).toEqual({ calls: [], usage: { input: 40, cacheRead: 5000, cacheWrite: 0, output: 300 }, text: '{"say":"Sol majeur."}' });
  });

  it('sans données (aiguilleur) : le message ne porte que le tour, aucun bloc vide', async () => {
    const http = fake(reply(200, written));
    await anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep }).complete({ ...analysis, catalog: '' });
    expect(JSON.parse(http.sent[0]!.init.body as string).messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '<question>tonalité ?</question>' }] }]);
  });

  it('consignes constantes (guide) : un point de cache sur le système, seulement sur demande', async () => {
    const http = fake(reply(200, written), reply(200, written));
    const client = anthropicClient({ key: 'k', model: 'm', fetch: http.fetchImpl, sleep: http.sleep });
    await client.complete({ ...analysis, catalog: '', text: { ...text, cacheInstructions: true } });
    await client.complete({ ...analysis, catalog: '' });
    expect(JSON.parse(http.sent[0]!.init.body as string).system).toEqual([{ type: 'text', text: 'consignes', cache_control: { type: 'ephemeral' } }]);
    expect(JSON.parse(http.sent[1]!.init.body as string).system).toEqual([{ type: 'text', text: 'consignes' }]);
  });

  it('count_tokens compte le même corps, sans max_tokens ni tool_choice', () => {
    const counted = countBody('m', analysis);
    expect(counted).not.toHaveProperty('max_tokens');
    expect(counted).not.toHaveProperty('tool_choice');
    expect(counted).not.toHaveProperty('tools');
    expect(counted).toMatchObject({ thinking: text.thinking, output_config: { format: { type: 'json_schema' } } });
  });

  it('refus ou sortie coupée : aucun texte rendu', async () => {
    const refused = fake(reply(200, { ...written, stop_reason: 'refusal', stop_details: { category: 'cyber' } }));
    expect(await anthropicClient({ key: 'k', model: 'm', fetch: refused.fetchImpl, sleep: refused.sleep }).complete(analysis)).toEqual({ calls: [], usage: expect.any(Object), refusal: 'cyber' });
    const cut = fake(reply(200, { ...written, stop_reason: 'max_tokens' }));
    expect(await anthropicClient({ key: 'k', model: 'm', fetch: cut.fetchImpl, sleep: cut.sleep }).complete(analysis)).toEqual({ calls: [], usage: expect.any(Object) });
  });
});
