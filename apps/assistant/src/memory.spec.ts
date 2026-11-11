import { describe, expect, it } from 'vitest';
import { head, isEdit, liveMemory, MEMORY_MAX, recentEdits, summarize, SUMMARY_MAX } from './memory';

describe('summarize', () => {
  it('nomme la commande, sa cible et ses réglages simples, jamais les notes', () => {
    const write = { command: 'write_notes', params: { part: 1, staff: 1, bars: [{ measure: 135, notes: 'C4/q D4/q' }, { measure: 136 }, { measure: 137 }] } };
    expect(summarize([write])).toBe('write_notes part=1 staff=1 bars=135-137');
  });

  it('enchaîne les commandes, cible d’abord, mesures non contiguës en liste', () => {
    const commands = [
      { command: 'add_measures', params: { count: 3, at: 'end' } },
      { command: 'transpose', target: { scope: 'measures', fromMeasure: 4, toMeasure: 8, part: 2 }, params: { semitones: -1 } },
      { command: 'write_notes', params: { track: 'new1', bars: [{ bar: 2 }, { bar: 3 }, { bar: 7 }] } },
    ];
    expect(summarize(commands)).toBe('add_measures count=3 at=end; transpose scope=measures fromMeasure=4 toMeasure=8 part=2 semitones=-1; write_notes track=new1 bars=2-3,7');
  });

  it('coupe un texte long (des paroles) et borne le résumé', () => {
    const lyrics = { command: 'distribute_lyrics', params: { part: 1, text: 'la '.repeat(500) } };
    const summary = summarize(Array(17).fill(lyrics));
    expect(summary).toContain('text=la la la la la la la la…');
    expect(Array.from(summary).length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('une réponse sans commande', () => {
    expect(summarize([])).toBe('nothing');
  });
});

describe('recentEdits', () => {
  it('repère les deux dernières modifications, les réponses intercalées comptent pour rien', () => {
    const edit = { request: 'r', commands: [] };
    const answer = { question: 'q', say: 's' };
    expect([...recentEdits([edit, answer, edit, answer, edit, answer], 2)]).toEqual([2, 4]);
    expect(isEdit(edit)).toBe(true);
    expect(isEdit(answer)).toBe(false);
    expect(MEMORY_MAX).toBe(6);
  });
});

describe('head', () => {
  it('coupe en points de code, sans marque : un emoji reste entier', () => {
    expect(head('音楽🎹abc', 3)).toBe('音楽🎹');
    expect(head('court', 300)).toBe('court');
  });
});

describe('liveMemory', () => {
  it('retire les modifications annulées, garde l’ordre, les réponses et les modifications en place', () => {
    const kept = { request: 'a', commands: [] };
    const answer = { question: 'q', say: 's' };
    expect(liveMemory([kept, { request: 'b', commands: [], undone: true }, answer])).toEqual([kept, answer]);
  });
});
