import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { deps } from '../../test/service-deps';
import { anthropicClient, type Usage } from '../anthropic';
import { MODEL } from '../config';
import type { JournalEntry } from '../journal';
import type { Plan } from '../store';
import { guide, type GuideThinking } from './guide';
import type { GuideAccount } from '../identity';
import type { GuideTurn } from './guide-prompt';

/**
 * Le banc du guide (spec hub/front `docs/specs/2026-11-18-chopy-guide-hub.md`, lot 6) : les cas de
 * `fixtures/guide-bench.json` passent par le vrai `guide()` et le vrai client, sur deux bras — sans réflexion (le réglage
 * livré, consignes en cache) et réflexion `low` (D8 : livrée seulement si elle gagne en routes justes). Chaque cas est jugé sur le code journalisé
 * (`codeOf`), le questionnaire servi (guide 3) : `ask:<question>@<connus>` tant qu'une réponse manque, `route:<app>/<mode>/<source>`
 * quand la demande et les réponses disent tout. Un cas à carnet est rejoué sans carnet : le carnet ne remplit jamais le questionnaire. Payant (~0,03 $ pour deux bras, banc du 2026-11-19) : sauté sans
 * `BENCH_LIVE`. La clé vient de `ANTHROPIC_API_KEY`, jamais affichée.
 *
 *   ANTHROPIC_API_KEY="$(<fichier)" BENCH_LIVE=1 BENCH_OUT=<dossier> pnpm exec vitest run src/guide/guide-bench.live.spec.ts
 */

const LIVE = Boolean(process.env.BENCH_LIVE);
const OUT = process.env.BENCH_OUT ?? path.join(tmpdir(), 'guide-bench');
const ARMS = (process.env.BENCH_ARMS ?? 'off,low').split(',') as Arm[];
const CONCURRENCY = 4;
/** Le seuil de la spec (§ 5.5) : 90 % des cas justes, sur chaque bras livrable. */
const THRESHOLD = 0.9;

type Arm = 'off' | 'low';

interface BenchCase {
  id: string;
  account: string;
  request: string;
  expect: string;
  expectWithoutNotes?: string;
  contextual?: boolean;
  lang?: string;
  app?: string;
  page?: GuideTurn['page'];
  credits?: GuideTurn['credits'];
  notes?: GuideTurn['notes'];
  answers?: GuideTurn['answers'];
  history?: GuideTurn['history'];
}

interface Run {
  id: string;
  arm: Arm;
  contextual: boolean;
  expect: string;
  got: string;
  ok: boolean;
  latencyMs: number;
  costUsd: number;
  usage: Usage | null;
}

const CASES = (JSON.parse(readFileSync(path.join(__dirname, 'fixtures/guide-bench.json'), 'utf8')) as { cases: BenchCase[] }).cases;

const ACCOUNT_BASE: GuideAccount = { plan: 'free', status: null, interval: null, billedBy: null, soloApp: null, cancelScheduled: false, periodEnd: null, pauseEligible: false };
const PAID: Partial<GuideAccount> = { status: 'active', interval: 'month', billedBy: 'stripe', periodEnd: '2026-12-05T00:00:00.000Z', pauseEligible: true };

/** Les préréglages de compte : `free`, `solo:<app>`, `galaxy`, `universe`, `galaxy:on_hold`, `galaxy:paused`, `galaxy:apple`, `unknown`. */
function accountOf(preset: string): { plan: Plan; account: GuideTurn['account'] } {
  if (preset === 'unknown') return { plan: 'free', account: 'unknown' };
  if (preset === 'free') return { plan: 'free', account: ACCOUNT_BASE };
  const [plan, detail] = preset.split(':') as [Exclude<Plan, 'free'>, string | undefined];
  const account: GuideAccount = { ...ACCOUNT_BASE, ...PAID, plan };
  if (plan === 'solo') account.soloApp = detail ?? null;
  else if (detail === 'apple') account.billedBy = 'apple';
  else if (detail === 'on_hold' || detail === 'paused') account.status = detail;
  return { plan, account };
}

function turnOf(benchCase: BenchCase, withNotes: boolean): GuideTurn & { plan: Plan } {
  const { plan, account } = accountOf(benchCase.account);
  const { request, lang, app, page, credits, answers, history, notes } = benchCase;
  return {
    plan,
    request,
    account,
    credits: credits ?? 'unknown',
    lastConversion: 'unknown',
    questionnaire: true,
    ...(lang ? { lang } : {}),
    ...(app ? { app } : {}),
    ...(page ? { page } : {}),
    ...(answers ? { answers } : {}),
    ...(history ? { history } : {}),
    ...(withNotes && notes ? { notes } : {}),
  };
}

async function runOne(key: string, arm: Arm, benchCase: BenchCase, withNotes: boolean): Promise<Run> {
  const thinking: GuideThinking = arm;
  const model = anthropicClient({ key, model: MODEL });
  const { all, journal } = deps({ model, modelName: MODEL, guideThinking: thinking, clock: () => performance.now(), now: () => new Date() });
  const turn = turnOf(benchCase, withNotes);
  const id = withNotes ? benchCase.id : `${benchCase.id}-sans-carnet`;
  await guide(all, turn, { requestId: id, turnId: id, userId: 'bench', request: turn.request, history: turn.history?.length ?? 0, plan: turn.plan } as never, performance.now());
  const entry = journal.record.mock.calls[0]![0] as JournalEntry & { code?: string };
  const pattern = withNotes ? benchCase.expect : benchCase.expectWithoutNotes!;
  const got = entry.code ?? entry.result;
  return { id, arm, contextual: Boolean(benchCase.contextual), expect: pattern, got, ok: new RegExp(pattern).test(got), latencyMs: entry.latencyMs, costUsd: entry.costUsd, usage: entry.usage };
}

async function pool<T>(tasks: (() => Promise<T>)[], size: number): Promise<T[]> {
  const results: T[] = Array.from({ length: tasks.length });
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
  return results;
}

const quantile = (values: number[], q: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
};
const mean = (values: number[]): number => values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
const pct = (part: number, whole: number): string => `${part}/${whole} (${((100 * part) / (whole || 1)).toFixed(1)} %)`;

function summary(runs: Run[]) {
  const outputs = runs.map((run) => run.usage?.output ?? 0);
  const contextual = runs.filter((run) => run.contextual);
  return {
    justes: pct(runs.filter((run) => run.ok).length, runs.length),
    contextuels: pct(contextual.filter((run) => run.ok).length, contextual.length),
    latenceMedianeS: (quantile(runs.map((run) => run.latencyMs), 0.5) / 1000).toFixed(2),
    latenceP90S: (quantile(runs.map((run) => run.latencyMs), 0.9) / 1000).toFixed(2),
    coutMoyenUsd: mean(runs.map((run) => run.costUsd)).toFixed(5),
    entreeMoyenne: Math.round(mean(runs.map((run) => run.usage?.input ?? 0))),
    lectureCacheMoyenne: Math.round(mean(runs.map((run) => run.usage?.cacheRead ?? 0))),
    sortieP95: quantile(outputs, 0.95),
    sortieMax: Math.max(0, ...outputs),
  };
}

function report(runs: Run[]): string {
  const rows = ARMS.map((arm) => [arm, summary(runs.filter((run) => run.arm === arm))] as const);
  const head = '| Bras | Justes | Contextuels | Latence médiane (s) | p90 (s) | Coût moyen ($) | Entrée | Lecture cache | Sortie p95 | Sortie max |\n|---|---|---|---|---|---|---|---|---|---|';
  const lines = rows.map(([arm, s]) => `| ${arm} | ${s.justes} | ${s.contextuels} | ${s.latenceMedianeS} | ${s.latenceP90S} | ${s.coutMoyenUsd} | ${s.entreeMoyenne} | ${s.lectureCacheMoyenne} | ${s.sortieP95} | ${s.sortieMax} |`);
  const misses = runs.filter((run) => !run.ok).map((run) => `- ${run.arm} ${run.id} : attendu \`${run.expect}\`, rendu \`${run.got}\``);
  return [head, ...lines, '', '### Écarts', ...(misses.length ? misses : ['aucun'])].join('\n');
}

describe.skipIf(!LIVE)('banc du guide, sur le vrai modèle', () => {
  it('chaque bras atteint le seuil de la spec', async () => {
    const key = process.env.ANTHROPIC_API_KEY;
    if (!key) throw new Error('ANTHROPIC_API_KEY absente');
    const variants = CASES.flatMap((benchCase) => [[benchCase, true], ...(benchCase.expectWithoutNotes ? [[benchCase, false]] : [])] as [BenchCase, boolean][]);
    const runs: Run[] = [];
    for (const arm of ARMS) {
      // Un premier appel seul écrit le cache des consignes : les suivants le relisent.
      const [first, ...rest] = variants.map(([benchCase, withNotes]) => () => runOne(key, arm, benchCase, withNotes));
      runs.push(await first!(), ...(await pool(rest, CONCURRENCY)));
    }
    mkdirSync(OUT, { recursive: true });
    writeFileSync(path.join(OUT, 'guide-bench.json'), JSON.stringify(runs, null, 2));
    writeFileSync(path.join(OUT, 'guide-bench.md'), report(runs));
    console.log(`banc du guide : ${OUT}/guide-bench.md\n${report(runs)}`);
    for (const arm of ARMS) {
      const armRuns = runs.filter((run) => run.arm === arm);
      // Le bras se lit dans l'écart rapporté : `off sous le seuil` attendu `off`.
      expect.soft(armRuns.filter((run) => run.ok).length / armRuns.length >= THRESHOLD ? arm : `${arm} sous le seuil`).toBe(arm);
    }
  }, 600_000);
});
