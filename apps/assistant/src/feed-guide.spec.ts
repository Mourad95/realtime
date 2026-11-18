import { describe, expect, it } from 'vitest';
import { turnMessage } from './feed';
import type { JournalEntry } from './journal';
import type { SlackMessage } from './slack/slack-webhook';

const AT = new Date('2026-11-09T10:15:00Z');

function entry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    at: AT,
    userId: '6650aa11bb22cc33dd44ee55',
    requestId: '0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b',
    conversationId: 'aa11bb22-cc33-4d44-8e55-ff6677889900',
    history: 2,
    lang: 'fr',
    app: 'pianoconvert',
    plan: 'galaxy',
    catalogVersion: '8b3343ec',
    model: 'claude-haiku-5-5',
    shape: { measures: 32, parts: ['piano', 'violin'], selection: { notes: 12, measures: 4 }, notesSent: 0 },
    usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200 },
    costUsd: 0.00214,
    latencyMs: 2430,
    result: 'commands',
    commands: ['transpose'],
    answer: JSON.stringify([{ command: 'transpose', target: { scope: 'measures', fromMeasure: 3, toMeasure: 8 }, params: { semitones: 2 } }]),
    request: 'Monte les mesures 3 à 8 d’un ton',
    ...overrides,
  };
}

/** Tout le texte d'un message, blocs compris, pour vérifier ce qu'un lecteur voit. */
const textOf = (message: SlackMessage) => JSON.stringify(message);

describe('fil du guide', () => {
  it('les autres formes du guide : leur titre, leurs choix ou leur route, jamais des guillemets vides', () => {
    const guided = (code: string, answer?: string) => textOf(turnMessage(entry({ capability: 'score.guide', result: 'say', code, commands: undefined, ...(answer ? { answer } : {}) }), 'PROD'));
    const ask = guided('ask:format=pdf,midi');
    expect(ask).toContain('🧭 Chopy guide : question à choix');
    expect(ask).toContain('Question posée, choix : pdf,midi');
    expect(ask).not.toContain('« »');
    const route = guided('route:pianoconvert/arrangement/youtube/simplified', 'Je vous ouvre PianoConvert.');
    expect(route).toContain('🧭 Chopy guide : route vers une app');
    expect(route).toContain('Chopy : « Je vous ouvre PianoConvert. »\\nRoute : pianoconvert/arrangement/youtube/simplified');
    expect(guided('route_refused:mode', 'Pas de mode ici.')).toContain('Motif : mode');
    expect(guided('cancel')).toContain('🧭 Chopy guide : résiliation (code fixe)');
    const human = guided('human:no_account');
    expect(human).toContain('🧭 Chopy guide : escalade vers l’équipe (code fixe)');
    expect(human).toContain('Mail à l’équipe (no_account).');
    expect(guided('human')).toContain('Mail à l’équipe.');
  });

  it('les questions du guide épuisées ont leur libellé de blocage', () => {
    expect(textOf(turnMessage(entry({ result: 'blocked', code: 'questions_exceeded', commands: undefined }), 'PROD'))).toContain('questions du mois au guide épuisées');
  });
});
