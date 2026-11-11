import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { CONFIG } from '../app.module';
import { AssistantController, ASSISTANT, type ScoreAnalyzeHandler } from '../assistant.controller';
import { BODY_LIMIT, buildApp } from '../main';
import { MEMORY_MAX } from '../memory';
import { MEMORY_BYTES } from '../memory-schema';
import { SAY_MAX } from '../say';
import { ANALYSIS_ENTRIES, ANALYSIS_NOTES_MAX } from './analysis-context';
import { analyzeBodySchema } from './analyze';

/**
 * La borne de corps (`BODY_LIMIT`, 256 Kio) face aux corps de l'Analyse. Le plus gros corps de la partition au schéma
 * tient. Celui du roll aussi, à un champ près : 128 choix d'instrument par piste sur 64 pistes, que le schéma admet
 * mais que le front n'envoie jamais (`rollModel.ts` `instrumentChoices` : la famille General MIDI de la piste, 8 au
 * plus). Un tel corps forgé reçoit 413, sans appel au service.
 */

const wide = (length: number) => '音'.repeat(length);
const ascii = (length: number) => 'x'.repeat(length);

/** Des entrées de notes qui remplissent ensemble le plafond de l'Analyse. */
function filled<T>(make: (text: string) => T, token: (index: number) => string): T[] {
  const per = Math.floor(ANALYSIS_NOTES_MAX / ANALYSIS_ENTRIES);
  const tokens: string[] = [];
  while ([...tokens, token(tokens.length)].join(' ').length + 2 <= per) tokens.push(token(tokens.length));
  return Array.from({ length: ANALYSIS_ENTRIES }, () => make(`${tokens.join(' ')} …`));
}

/** La mémoire commune pleine : six entrées jusqu'à sa borne en octets, réponses entières et modifications. */
function fullMemory() {
  const answers = Array.from({ length: 3 }, () => ({ question: wide(300), say: wide(SAY_MAX) }));
  const memory = (notes: number) => [...answers, ...Array.from({ length: MEMORY_MAX - answers.length }, () => ({ request: wide(300), commands: [{ command: 'write_notes', params: { bars: [{ measure: 1, notes: ascii(notes) }] } }] }))];
  let notes = Math.floor(MEMORY_BYTES / MEMORY_MAX);
  while (Buffer.byteLength(JSON.stringify(memory(notes))) > MEMORY_BYTES) notes -= 1;
  return memory(notes);
}

const common = () => ({
  requestId: '00000000-0000-4000-8000-000000000000',
  turnId: '00000000-0000-4000-8000-000000000002',
  question: wide(300),
  history: fullMemory(),
  conversationId: '00000000-0000-4000-8000-000000000001',
  lang: 'zh-Hant',
  app: ascii(32),
});

function largestScore() {
  const part = { name: wide(200), type: ascii(16), clefs: Array(4).fill(ascii(16)), tab: { mode: ascii(16), tuning: ascii(64), capo: 24 }, hidden: false, added: true, transpose: { chromatic: -48, diatonic: -28 } };
  const context = {
    title: wide(200),
    composer: wide(200),
    time: { beats: 64, beatType: 64 },
    tempo: { bpm: 1000, beatUnit: ascii(16), dotted: false },
    keyFifths: -7,
    measureCount: 10_000,
    parts: Array(64).fill(part),
    selection: { notes: 1_000_000, fromMeasure: 10_000, toMeasure: 10_000, parts: Array(64).fill(64) },
    notes: filled((text) => ({ measure: 10_000, part: 64, staff: 4, text }), (index) => `${(index % 9) + 1}@${(index % 9) + 1}:C4/q`),
    notesWindow: { fromMeasure: 1, toMeasure: 10_000 },
  };
  return { surface: 'score', context, ...common() };
}

function largestRoll(choices: number) {
  const track = { name: wide(200), instrument: 'gm-127', notes: 1_000_000, range: [0, 127], muted: false, solo: false, volume: 150, pan: -100, choices: Array(choices).fill(`a${ascii(15)}`), added: true };
  const context = {
    bars: 10_000,
    meters: Array(16).fill({ bar: 10_000, num: 64, den: 64 }),
    tempos: Array(8).fill({ bar: 10_000, bpm: 1000 }),
    moreTempos: 10_000,
    grids: Array(16).fill('1/128T'),
    ccLanes: Array(16).fill('cc127'),
    tracks: Array(64).fill(track),
    selection: { notes: 1_000_000, fromBar: 10_000, toBar: 10_000, tracks: Array(64).fill(64) },
    notes: filled((text) => ({ track: 64, bar: 10_000, text }), (index) => `@${(index % 9) + 1}:C#4/1~127`),
    notesWindow: { fromBar: 1, toBar: 10_000 },
  };
  return { surface: 'roll', context, ...common() };
}

const scoreAnalyze = vi.fn<ScoreAnalyzeHandler>(async () => ({ status: 503, body: { error: 'assistant_unavailable' } }));

class TestModule {}
Module({
  controllers: [AssistantController],
  providers: [
    { provide: CONFIG, useValue: { port: 0 } },
    { provide: ASSISTANT, useValue: { scoreAnalyze } },
  ],
})(TestModule);

async function post(body: unknown) {
  const app = await buildApp(TestModule);
  const payload = JSON.stringify(body);
  const res = await app.inject({ method: 'POST', url: '/api/assistant/score-analyze', headers: { 'content-type': 'application/json' }, payload });
  await app.close();
  return { status: res.statusCode, bytes: Buffer.byteLength(payload) };
}

describe('score-analyze et la borne de corps', () => {
  it.each([
    ['la partition à toutes ses bornes', largestScore()],
    ['le roll à ses bornes, 8 choix d’instrument par piste comme le front', largestRoll(8)],
  ])('laisse passer %s', async (_, body) => {
    expect(analyzeBodySchema.safeParse(body).success).toBe(true);
    scoreAnalyze.mockClear();
    const { status, bytes } = await post(body);
    expect(bytes).toBeLessThanOrEqual(BODY_LIMIT);
    expect(status).not.toBe(413);
    expect(scoreAnalyze).toHaveBeenCalledTimes(1);
  });

  it('un roll forgé à 128 choix par piste, que le front n’envoie pas, reçoit 413 sans appel au service', async () => {
    const body = largestRoll(128);
    expect(analyzeBodySchema.safeParse(body).success).toBe(true);
    scoreAnalyze.mockClear();
    const { status, bytes } = await post(body);
    expect(bytes).toBeGreaterThan(BODY_LIMIT);
    expect(status).toBe(413);
    expect(scoreAnalyze).not.toHaveBeenCalled();
  });
});
