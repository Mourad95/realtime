import { describe, expect, it } from 'vitest';
import type { Completion } from './anthropic';
import { canonicalKinds, catalogFor, CATALOGS } from './catalog/catalog';
import { aloneErrors, judge } from './judge';

const { tools } = catalogFor(CATALOGS.get('8b3343ec')!, new Set(['piano']));
const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
const run = (...calls: Completion['calls']) => judge({ calls, usage }, tools);
const tempo = { name: 'set_tempo', input: { params: { bpm: 90 } } };

describe('judge', () => {
  it('add_measures puis une écriture par portée : jusqu’à 17 commandes, pas une de plus', () => {
    const add = { name: 'add_measures', input: { params: { after: 37, count: 2 } } };
    const reply = run(add, ...Array.from({ length: 16 }, () => tempo));
    expect(reply.result).toBe('commands');
    expect(run(add, ...Array.from({ length: 17 }, () => tempo)).result).not.toBe('commands');
  });

  it('rend les commandes valides dans l’ordre, cible comprise', () => {
    const transpose = { name: 'transpose_score', input: { params: { semitones: 2 } } };
    expect(run(tempo, transpose)).toEqual({
      reply: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }, { command: 'transpose_score', params: { semitones: 2 } }] },
      result: 'commands',
    });
  });

  it('création de notes : plusieurs insert_note du vrai catalogue passent, dans l’ordre', () => {
    const note = (measure: number, step: string) => ({ part: 1, measure, beat: 1, staff: 1, step, octave: 4, figure: 'quarter' });
    const insert = (measure: number, step: string) => ({ name: 'insert_note', input: { params: note(measure, step) } });
    expect(run(insert(3, 'C'), insert(3, 'E'), insert(5, 'G'))).toEqual({
      reply: { commands: [{ command: 'insert_note', params: note(3, 'C') }, { command: 'insert_note', params: note(3, 'E') }, { command: 'insert_note', params: note(5, 'G') }] },
      result: 'commands',
    });
  });

  it('création de notes : une note sans mesure, ou une dix-huitième note, ne passe pas', () => {
    const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };
    const params = { part: 1, measure: 3, beat: 1, staff: 1, step: 'C', octave: 4, figure: 'quarter' };
    const { measure: _measure, ...sansMesure } = params;
    expect(run({ name: 'insert_note', input: { params: sansMesure } })).toEqual(invalid);
    expect(run(...Array.from({ length: 18 }, () => ({ name: 'insert_note', input: { params } })))).toEqual(invalid);
  });

  it('refus du modèle : hors sujet, même si des appels l’accompagnent, la catégorie gardée pour le journal', () => {
    expect(judge({ calls: [tempo], usage, refusal: 'cyber' }, tools)).toEqual({ reply: { refuse: 'out_of_scope' }, result: 'refusal', refusal: 'cyber' });
    expect(judge({ calls: [], usage, refusal: null }, tools)).toEqual({ reply: { refuse: 'out_of_scope' }, result: 'refusal', refusal: null });
  });

  it('refuse et clarify seuls : un code, jamais le texte du modèle', () => {
    expect(run({ name: 'refuse', input: { params: { reason: 'out_of_scope' } } })).toEqual({ reply: { refuse: 'out_of_scope' }, result: 'refuse' });
    expect(run({ name: 'clarify', input: { params: { missing: 'lyric_change' } } })).toEqual({ reply: { clarify: 'lyric_change' }, result: 'clarify' });
  });

  it('sortie inexploitable : vide, trop longue, outil inconnu ou hors variante, entrée hors schéma, méta accompagnée', () => {
    const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };
    expect(run()).toEqual(invalid);
    expect(run(...Array.from({ length: 18 }, () => tempo))).toEqual(invalid);
    expect(run({ name: 'rm_rf', input: {} })).toEqual(invalid);
    expect(run({ name: 'set_hihat', input: { params: {} } })).toEqual(invalid);
    expect(run({ name: 'set_tempo', input: { params: { bpm: 999 } } })).toEqual(invalid);
    expect(run({ name: 'set_tempo', input: 'bpm 90' })).toEqual(invalid);
    expect(run(tempo, { name: 'refuse', input: { params: { reason: 'unsupported' } } })).toEqual(invalid);
  });


  it('une commande sans paramètre sort avec params vide, la forme que le front valide', () => {
    const target = { scope: 'measures', fromMeasure: 1, toMeasure: 1 };
    expect(run({ name: 'delete', input: { target } })).toEqual({ reply: { commands: [{ command: 'delete', target, params: {} }] }, result: 'commands' });
    expect(run({ name: 'clean_short_notes', input: {} })).toEqual({ reply: { commands: [{ command: 'clean_short_notes', params: {} }] }, result: 'commands' });
  });
  it('la cible rangée dans params revient à sa place, vu au vrai modèle sur delete et set_lyrics', () => {
    const target = { scope: 'measures', fromMeasure: 3, toMeasure: 3, part: 1 };
    expect(run({ name: 'delete', input: { params: { target } } })).toEqual({ reply: { commands: [{ command: 'delete', target, params: {} }] }, result: 'commands' });
    expect(run({ name: 'set_lyrics', input: { params: { target, text: 'amour', beat: 1 } } })).toEqual({
      reply: { commands: [{ command: 'set_lyrics', target, params: { text: 'amour', beat: 1 } }] },
      result: 'commands',
    });
  });

  it('un params vide passe sur un outil qui n’en déclare pas, et sur lui seulement', () => {
    const target = { scope: 'measures', fromMeasure: 4 };
    expect(run({ name: 'delete', input: { target, params: {} } }).result).toBe('commands');
    expect(run({ name: 'set_tempo', input: { params: {} } })).toEqual({ reply: { refuse: 'not_understood' }, result: 'invalid' });
  });

  it('le catalogue du front : la cible par note et merge_rests passent', () => {
    const target = { scope: 'measures', fromMeasure: 38, fromNote: 1, toNote: 2 };
    expect(run({ name: 'set_tie', input: { target, params: { on: true } } })).toEqual({ reply: { commands: [{ command: 'set_tie', target, params: { on: true } }] }, result: 'commands' });
    expect(run({ name: 'merge_rests', input: { target } })).toEqual({ reply: { commands: [{ command: 'merge_rests', target, params: {} }] }, result: 'commands' });
  });

  it('params rendu en texte JSON, même avec une accolade de trop ou sans la dernière, se relit, vu au vrai modèle sur write_notes ; un texte illisible reste invalide', () => {
    const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };
    const expected = { reply: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }] }, result: 'commands' };
    const text = JSON.stringify({ bpm: 90 });
    expect(run({ name: 'set_tempo', input: { params: text } })).toEqual(expected);
    expect(run({ name: 'set_tempo', input: { params: `${text}}` } })).toEqual(expected);
    expect(run({ name: 'set_tempo', input: { params: text.slice(0, -1) } })).toEqual(expected);
    expect(run({ name: 'set_tempo', input: { params: `${text}</invoke>\n</invoke>\n` } })).toEqual(expected);
    expect(run({ name: 'set_tempo', input: { params: '{bpm' } })).toEqual(invalid);
    expect(run({ name: 'set_tempo', input: { params: '90' } })).toEqual(invalid);
  });

  it('une cible rendue en texte JSON suivi de balises parasites se relit, vu au vrai modèle sur le roll', () => {
    const target = { scope: 'measures', fromMeasure: 4 };
    expect(run({ name: 'delete', input: { target: `${JSON.stringify(target)}</invoke>\n</invoke>\n` } })).toEqual({ reply: { commands: [{ command: 'delete', target, params: {} }] }, result: 'commands' });
  });

  it('deux cibles, ou une cible malformée : le schéma refuse, rien n’est deviné', () => {
    const target = { scope: 'measures', fromMeasure: 4 };
    const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };
    expect(run({ name: 'set_lyrics', input: { target, params: { target, text: 'a' } } })).toEqual(invalid);
    expect(run({ name: 'delete', input: { params: { target: { scope: 'nulle part' } } } })).toEqual(invalid);
  });
});

describe('judge, catalogue du roll (banc réel du 2026-11-09)', () => {
  const roll = CATALOGS.get('27867157')!;
  const rollTools = catalogFor(roll, canonicalKinds(roll)).tools;
  const runRoll = (...calls: Completion['calls']) => judge({ calls, usage }, rollTools);
  const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };

  it('clarify sans enveloppe params : la question part, au lieu de « pas compris »', () => {
    expect(runRoll({ name: 'clarify', input: { missing: 'which_notes' } })).toEqual({ reply: { clarify: 'which_notes' }, result: 'clarify' });
  });

  it('la piste rangée dans params rejoint la cible présente, sans écraser la sienne', () => {
    const target = { scope: 'bars', fromBar: 5, toBar: 6 };
    expect(runRoll({ name: 'delete', input: { target, params: { track: 3 } } })).toEqual({
      reply: { commands: [{ command: 'delete', target: { ...target, track: 3 }, params: {} }] },
      result: 'commands',
    });
    expect(runRoll({ name: 'delete', input: { target: { ...target, track: 1 }, params: { track: 3 } } })).toEqual(invalid);
  });

  it('une clé que params déclare reste dans params ; sans cible, rien ne bouge', () => {
    const target = { scope: 'selection' };
    const to = { bar: 8, beat: 1 };
    expect(runRoll({ name: 'duplicate_notes', input: { target, params: { to, track: 5 } } })).toEqual({
      reply: { commands: [{ command: 'duplicate_notes', target, params: { to, track: 5 } }] },
      result: 'commands',
    });
    expect(runRoll({ name: 'delete', input: { params: { track: 3 } } })).toEqual(invalid);
  });

  it('une cible bornée sans scope prend la portée de sa borne ; sans borne de mesure ni de piste, rien ne se déduit', () => {
    const params = { from: 60, to: 110 };
    expect(runRoll({ name: 'velocity_ramp', input: { target: { fromBar: 5, toBar: 8, track: 1 }, params } })).toEqual({
      reply: { commands: [{ command: 'velocity_ramp', target: { scope: 'bars', fromBar: 5, toBar: 8, track: 1 }, params }] },
      result: 'commands',
    });
    expect(runRoll({ name: 'velocity_ramp', input: { target: { track: 1 }, params } })).toEqual({
      reply: { commands: [{ command: 'velocity_ramp', target: { scope: 'track', track: 1 }, params }] },
      result: 'commands',
    });
    expect(runRoll({ name: 'velocity_ramp', input: { target: { piece: 'snare' }, params } })).toEqual(invalid);
  });
});

describe('aloneErrors', () => {
  const refuse = { name: 'refuse', input: { params: { reason: 'unsupported' } }, id: 'r' };
  const content = [{ type: 'tool_use' }];
  const errors = (calls: Completion['calls'], over: Partial<Completion> = {}) => aloneErrors({ calls, usage, content, ...over });

  it('un refus joint à une édition : chaque appel en erreur, la raison dite, le refus seul demandé', () => {
    expect(errors([{ ...tempo, id: 't' }, refuse])).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 't',
        is_error: true,
        content:
          'Not applied: you also called refuse, so part of this request cannot be done as asked; the editor then applies none of its edits, this one included. Do not call it again. Reply with refuse alone.',
      },
      {
        type: 'tool_result',
        tool_use_id: 'r',
        is_error: true,
        content: 'Not applied: you called refuse, so part of this request cannot be done as asked. refuse must be the only call of the reply. Reply with refuse alone, same params, and no other call.',
      },
    ]);
    const clarify = { name: 'clarify', input: { params: { missing: 'which_part' } }, id: 'c' };
    expect(errors([clarify, { ...tempo, id: 't' }])![1]!.content).toContain('Reply with clarify alone.');
  });

  it('rien à rejouer : un appel seul, des éditions sans méta, un appel sans id, un tour sans contenu ou deux méta-commandes', () => {
    expect(errors([refuse])).toBeNull();
    expect(errors([{ ...tempo, id: 't' }, { ...tempo, id: 'u' }])).toBeNull();
    expect(errors([tempo, refuse])).toBeNull();
    expect(errors([{ ...tempo, id: 't' }, refuse], { content: undefined })).toBeNull();
    const clarify = { name: 'clarify', input: { params: { missing: 'which_part' } }, id: 'c' };
    expect(errors([clarify, refuse])).toBeNull();
    expect(errors([refuse, clarify, { ...tempo, id: 't' }])).toBeNull();
  });

  it('tell ne compte pas : un refus et sa phrase passent sans rejeu ; joint à une édition, tell reçoit lui aussi son erreur', () => {
    const tell = { name: 'tell', input: { message: 'Fait.' }, id: 'w' };
    expect(errors([refuse, tell])).toBeNull();
    expect(errors([{ ...tempo, id: 't' }, refuse, tell])!.map(({ tool_use_id }) => tool_use_id)).toEqual(['t', 'r', 'w']);
  });
});

describe('judge, graphie des figures (banc multi-tours R du 2026-11-15)', () => {
  const drums = catalogFor(CATALOGS.get('73dd9d34')!, new Set(['drums', 'piano'])).tools;
  const strike = (figure: unknown) => judge({ calls: [{ name: 'insert_drum', input: { params: { part: 2, measure: 1, beat: 1, piece: 'hh', figure } } }], usage }, drums);
  const figureOf = (judged: ReturnType<typeof judge>) => (judged.reply as { commands?: { params: { figure?: unknown } }[] }).commands?.[0]?.params.figure;

  it('eighth, sixteenth et thirty-second prennent la graphie du schéma : 8th, 16th, 32nd', () => {
    expect(figureOf(strike('eighth'))).toBe('8th');
    expect(figureOf(strike('Sixteenth'))).toBe('16th');
    expect(figureOf(strike('thirty-second'))).toBe('32nd');
    expect(figureOf(strike('quarter'))).toBe('quarter');
  });

  it('un autre texte reste tel quel et le schéma le refuse ; un outil sans figure n’en reçoit pas', () => {
    expect(strike('croche')).toEqual({ reply: { refuse: 'not_understood' }, result: 'invalid' });
    expect(strike(8)).toEqual({ reply: { refuse: 'not_understood' }, result: 'invalid' });
    expect(run(tempo)).toEqual({ reply: { commands: [{ command: 'set_tempo', params: { bpm: 90 } }] }, result: 'commands' });
  });
});

describe('judge, catalogue courant 47f05f2f (faux invalid de la prod du 2026-12-01)', () => {
  const current = catalogFor(CATALOGS.get('47f05f2f')!, new Set(['piano'])).tools;
  const now = (calls: Completion['calls'], measures?: number) => judge({ calls, usage }, current, measures);
  const invalid = { reply: { refuse: 'not_understood' }, result: 'invalid' };

  it('une commande dont params est exigé sans clé obligatoire passe sans params, ou avec params vide', () => {
    for (const input of [{}, { params: {} }]) {
      expect(now([{ name: 'read_notes', input }])).toEqual({ reply: { commands: [{ command: 'read_notes', params: {} }] }, result: 'commands' });
      expect(now([{ name: 'clean_short_notes', input }])).toEqual({ reply: { commands: [{ command: 'clean_short_notes', params: {} }] }, result: 'commands' });
    }
    const target = { scope: 'measures', fromMeasure: 2, toMeasure: 3 };
    expect(now([{ name: 'merge_rests', input: { target } }])).toEqual({ reply: { commands: [{ command: 'merge_rests', target, params: {} }] }, result: 'commands' });
    expect(now([{ name: 'delete', input: { target, params: {} } }])).toEqual({ reply: { commands: [{ command: 'delete', target, params: {} }] }, result: 'commands' });
  });

  it('params vide reste invalide quand une clé est exigée', () => {
    expect(now([{ name: 'set_tempo', input: { params: {} } }])).toEqual(invalid);
    expect(now([{ name: 'set_tempo', input: {} }])).toEqual(invalid);
  });

  it('read_notes garde ses bornes', () => {
    expect(now([{ name: 'read_notes', input: { params: { fromMeasure: 2, toMeasure: 4 } } }])).toEqual({ reply: { commands: [{ command: 'read_notes', params: { fromMeasure: 2, toMeasure: 4 } }] }, result: 'commands' });
  });

  it('une partie entière, scope part sur un outil qui ne le liste pas, devient toutes ses mesures, le nombre connu', () => {
    const part = { scope: 'part', part: 2 };
    expect(now([{ name: 'merge_rests', input: { target: part } }], 24)).toEqual({
      reply: { commands: [{ command: 'merge_rests', target: { scope: 'measures', fromMeasure: 1, toMeasure: 24, part: 2 }, params: {} }] },
      result: 'commands',
    });
    const bars = { scope: 'part', part: 2, fromMeasure: 3, toMeasure: 5 };
    expect(now([{ name: 'merge_rests', input: { target: bars } }], 24)).toEqual({
      reply: { commands: [{ command: 'merge_rests', target: { scope: 'measures', fromMeasure: 3, toMeasure: 5, part: 2 }, params: {} }] },
      result: 'commands',
    });
  });

  it('scope part reste invalide sans nombre de mesures, sans partie, ou avec une seule borne ; un outil qui liste part le garde', () => {
    expect(now([{ name: 'merge_rests', input: { target: { scope: 'part', part: 2 } } }])).toEqual(invalid);
    expect(now([{ name: 'merge_rests', input: { target: { scope: 'part' } } }], 24)).toEqual(invalid);
    expect(now([{ name: 'merge_rests', input: { target: { scope: 'part', part: 2, fromMeasure: 3 } } }], 24)).toEqual(invalid);
    const target = { scope: 'part', part: 1 };
    expect(now([{ name: 'transpose', input: { target, params: { semitones: 2 } } }], 24)).toEqual({ reply: { commands: [{ command: 'transpose', target, params: { semitones: 2 } }] }, result: 'commands' });
  });
});
