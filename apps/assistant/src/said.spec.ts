import { describe, expect, it } from 'vitest';
import type { Completion } from './anthropic';
import type { Tool } from './catalog/catalog';
import { SAID, TELL, TELL_TOOL, unsaid, withSaid } from './said';

/** La phrase de l'Édition réfléchie (spec 2026-11-15-chopy-edition-reflechie §2.2), miroir de front `bench/prompt.ts`. */
const clarify: Tool = {
  name: 'clarify',
  description: 'Ask',
  input_schema: { type: 'object', properties: { params: { type: 'object', properties: { missing: { type: 'string' } }, required: ['missing'] } }, required: ['params'] },
};
const tempo: Tool = { name: 'set_tempo', description: 'Tempo', input_schema: { type: 'object', properties: { params: { type: 'object', properties: { bpm: { type: 'number' } } } } } };
const usage = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1 };

describe('withSaid', () => {
  it('exige message dans params de clarify et refuse, à côté des champs du catalogue', () => {
    const params = withSaid(clarify).input_schema.properties!.params!;
    expect(Object.keys(params.properties!)).toEqual(['missing', SAID]);
    expect(params.required).toEqual(['missing', SAID]);
    expect(params.properties![SAID]!.description).toContain('language of the text in <request>');
    expect(clarify.input_schema.properties!.params!.required).toEqual(['missing']);
  });

  it('laisse les autres outils tels quels', () => {
    expect(withSaid(tempo)).toBe(tempo);
  });
});

describe('unsaid', () => {
  it('retire la phrase de l’appel avant le juge et la rend telle qu’écrite', () => {
    const completion: Completion = { calls: [{ name: 'clarify', input: { params: { missing: 'which_notes', [SAID]: 'Quelles mesures ?' } }, id: 't1' }], usage };
    expect(unsaid(completion)).toEqual({ completion: { calls: [{ name: 'clarify', input: { params: { missing: 'which_notes' } }, id: 't1' }], usage }, said: 'Quelles mesures ?' });
  });

  it('sans phrase, rien ne change et said est absent ; une phrase non textuelle sort quand même, pour le contrôle', () => {
    const plain: Completion = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90, [SAID]: 'non' } } }], usage };
    expect(unsaid(plain)).toEqual({ completion: plain });
    const odd: Completion = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported', [SAID]: 42 } } }], usage };
    expect(unsaid(odd).said).toBe(42);
    expect(unsaid(odd).completion.calls[0]!.input).toEqual({ params: { reason: 'unsupported' } });
  });

  it('tell sort des appels ; sa phrase vient après celle d’un clarify ou d’un refuse, lue au premier niveau ou dans params', () => {
    const told: Completion = { calls: [{ name: 'set_tempo', input: { params: { bpm: 90 } }, id: 't' }, { name: TELL, input: { [SAID]: 'Tempo passé à 90.' }, id: 'w' }], usage };
    expect(unsaid(told)).toEqual({ completion: { calls: [told.calls[0]], usage }, said: 'Tempo passé à 90.' });
    const nested: Completion = { calls: [{ name: TELL, input: { params: { [SAID]: 'Fait.' } } }], usage };
    expect(unsaid(nested)).toEqual({ completion: { calls: [], usage }, said: 'Fait.' });
    const both: Completion = { calls: [{ name: TELL, input: { [SAID]: 'Fait.' } }, { name: 'refuse', input: { params: { reason: 'unsupported', [SAID]: 'Impossible.' } } }], usage };
    expect(unsaid(both).said).toBe('Impossible.');
    expect(unsaid({ calls: [{ name: TELL, input: {} }], usage })).toEqual({ completion: { calls: [], usage } });
    const bare: Completion = { calls: [{ name: 'refuse', input: { params: { reason: 'unsupported' } } }, { name: TELL, input: { [SAID]: 'J’ai transposé.' } }], usage };
    expect(unsaid(bare)).toEqual({ completion: { calls: [bare.calls[0]], usage } });
  });
});

describe('unsaid, phrase hors de params (prod du 2026-12-01, conversation 84c1d755)', () => {
  it('refuse rendu à plat, {reason, message} sans params : la phrase sort, reason reste pour le juge', () => {
    const flat: Completion = { calls: [{ name: 'refuse', input: { reason: 'unsupported', [SAID]: 'I can’t do that.' }, id: 'r' }], usage };
    expect(unsaid(flat)).toEqual({ completion: { calls: [{ name: 'refuse', input: { reason: 'unsupported' }, id: 'r' }], usage }, said: 'I can’t do that.' });
  });

  it('params rendu en texte JSON : relu, la phrase sort ; un texte illisible reste tel quel', () => {
    const text = JSON.stringify({ missing: 'which_notes', [SAID]: 'Which bars?' });
    const asText: Completion = { calls: [{ name: 'clarify', input: { params: text } }], usage };
    expect(unsaid(asText)).toEqual({ completion: { calls: [{ name: 'clarify', input: { params: { missing: 'which_notes' } } }], usage }, said: 'Which bars?' });
    const odd: Completion = { calls: [{ name: 'clarify', input: { params: '{missing' } }], usage };
    expect(unsaid(odd)).toEqual({ completion: odd });
  });

  it('une commande d’édition à plat garde ses champs : seuls clarify et refuse portent une phrase', () => {
    const plain: Completion = { calls: [{ name: 'set_tempo', input: { bpm: 90, [SAID]: 'non' } }], usage };
    expect(unsaid(plain)).toEqual({ completion: plain });
  });
});

describe('TELL_TOOL', () => {
  it('exige message au premier niveau, avec la description de la langue', () => {
    expect(TELL_TOOL.input_schema.required).toEqual([SAID]);
    expect(TELL_TOOL.input_schema.properties![SAID]!.description).toContain('language of the text in <request>');
  });
});
