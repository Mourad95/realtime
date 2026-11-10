import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { API_VERSION, countBody } from './anthropic';
import { CATALOGS, catalogFor } from './catalog/catalog';
import { MODEL } from './config';
import { instructionsFor } from './prompt';

/**
 * Le préfixe mis en cache (outils et système), compté par `count_tokens` pour chaque version du catalogue : sans
 * partie, chaque type de partie seul, tous les types. Aucune inférence, aucun coût (skill claude-api,
 * `shared/cost-optimization.md`). Sauté sans `COUNT_TOKENS_ENV_FILE`, le fichier qui porte `ANTHROPIC_API_KEY` ;
 * la clé n'est jamais affichée.
 *
 *   COUNT_TOKENS_ENV_FILE=<fichier> pnpm exec vitest run src/prefix-tokens.live.spec.ts
 */

const ENV_FILE = process.env.COUNT_TOKENS_ENV_FILE;
/** Haiku 5.5 : un préfixe plus court ne se met pas en cache, sans erreur (skill claude-api, `shared/prompt-caching.md`). */
const CACHE_MIN_TOKENS = 512;
const COUNT_URL = 'https://api.anthropic.com/v1/messages/count_tokens';
const TURN = '<request>\nx\n</request>';

async function count(key: string, body: unknown): Promise<number> {
  const response = await fetch(COUNT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': API_VERSION },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`count_tokens : HTTP ${response.status} ${await response.text()}`);
  return ((await response.json()) as { input_tokens: number }).input_tokens;
}

function keyFrom(file: string): string {
  const key = parseEnv(readFileSync(file, 'utf8')).ANTHROPIC_API_KEY;
  if (!key) throw new Error(`ANTHROPIC_API_KEY absente de ${file}`);
  return key;
}

describe.skipIf(!ENV_FILE)('préfixe en cache, compté par count_tokens', () => {
  it('chaque combinaison atteint le minimum de cache de Haiku 5.5', async () => {
    const key = keyFrom(ENV_FILE ?? '');
    const rows = ['| catalogue | parties | jetons |', '|---|---|---:|'];
    let smallest = Infinity;
    for (const [version, exported] of CATALOGS) {
      const types = exported.instrumentTypes.map(({ type }) => type);
      const sets: [string, string[]][] = [['aucune', []], ...types.map((type): [string, string[]] => [type, [type]]), ['toutes', types]];
      for (const [label, kinds] of sets) {
        const catalog = catalogFor(exported, new Set(kinds));
        const tokens = await count(key, countBody(MODEL, { instructions: instructionsFor(version), catalog: catalog.prompt, tools: catalog.tools, turn: TURN }));
        smallest = Math.min(smallest, tokens);
        rows.push(`| ${version} | ${label} | ${tokens} |`);
      }
    }
    process.stdout.write(`${rows.join('\n')}\n`);
    expect(smallest).toBeGreaterThanOrEqual(CACHE_MIN_TOKENS);
  }, 300_000);
});
