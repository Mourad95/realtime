import { describe, expect, it } from 'vitest';
import type { Completion } from './anthropic';
import { catalogFor, CATALOGS } from './catalog/catalog';
import { judge } from './judge';

const { tools } = catalogFor([...CATALOGS.values()][0]!, new Set(['piano']));
const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const run = (...calls: Completion['calls']) => judge({ calls, usage }, tools);
const tempo = { name: 'set_tempo', input: { params: { bpm: 90 } } };

describe('judge', () => {
  it('rend les commandes valides dans l’ordre, cible comprise', () => {
    const transpose = { name: 'transpose_score', input: { params: { semitones: 2 } } };
    expect(run(tempo, transpose)).toEqual({
      reply: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }, { command: 'transpose_score', params: { semitones: 2 } }] },
      result: 'commands',
    });
  });

  it('refuse et clarify seuls : un code, jamais le texte du modèle', () => {
    expect(run({ name: 'refuse', input: { params: { reason: 'out_of_scope' } } })).toEqual({ reply: { refuse: 'out_of_scope' }, result: 'refuse' });
    expect(run({ name: 'clarify', input: { params: { question: 'Quelle partie ?' } } })).toEqual({ reply: { clarify: 'ambiguous' }, result: 'clarify', question: 'Quelle partie ?' });
  });

  it('sortie inexploitable : vide, trop longue, outil inconnu ou hors variante, entrée hors schéma, méta accompagnée', () => {
    const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };
    expect(run()).toEqual(invalid);
    expect(run(...Array.from({ length: 6 }, () => tempo))).toEqual(invalid);
    expect(run({ name: 'rm_rf', input: {} })).toEqual(invalid);
    expect(run({ name: 'set_hihat', input: { params: {} } })).toEqual(invalid);
    expect(run({ name: 'set_tempo', input: { params: { bpm: 999 } } })).toEqual(invalid);
    expect(run({ name: 'set_tempo', input: 'bpm 90' })).toEqual(invalid);
    expect(run(tempo, { name: 'refuse', input: { params: { reason: 'unsupported' } } })).toEqual(invalid);
  });

});
