import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { looseCommands, MEMORY_BYTES, memorySchema } from './memory-schema';
import { SAY_MAX } from './say';

const schema = memorySchema(looseCommands);
const edit = (notes = '') => ({ request: 'ajoute trois mesures', commands: [{ command: 'write_notes', params: { part: 1, bars: [{ measure: 1, notes }] } }] });
const answer = { question: 'Qui a écrit ces notes ?', say: 'Je les ai écrites à ta demande.' };

describe('memorySchema', () => {
  it('admet un fil mêlé de modifications et de réponses, six entrées au plus', () => {
    expect(schema.safeParse([edit(), answer, edit(), answer, edit(), answer]).success).toBe(true);
    expect(schema.safeParse([edit(), answer, edit(), answer, edit(), answer, edit()]).success).toBe(false);
  });

  it('borne chaque entrée : demande à 300 caractères, réponse à SAY_MAX', () => {
    expect(schema.safeParse([{ question: '音'.repeat(300), say: '音'.repeat(SAY_MAX) }]).success).toBe(true);
    expect(schema.safeParse([{ question: '音'.repeat(301), say: 's' }]).success).toBe(false);
    expect(schema.safeParse([{ question: 'q', say: 's'.repeat(SAY_MAX + 1) }]).success).toBe(false);
    expect(schema.safeParse([{ request: 'r' }]).success).toBe(false);
  });

  it('une question vide ou blanche se refuse, comme la question du tour (`analyze.ts`)', () => {
    expect(schema.safeParse([{ question: '   ', say: 's' }]).success).toBe(false);
    expect(schema.safeParse([{ question: '', say: 's' }]).success).toBe(false);
    expect(schema.parse([{ question: '  Qui ?  ', say: 's' }])).toEqual([{ question: 'Qui ?', say: 's' }]);
  });

  it('une demande blanche se refuse aussi, mais une demande écrite passe telle quelle : le prompt de l\'Édition la rend sans retouche', () => {
    expect(schema.safeParse([{ request: '  ', commands: [] }]).success).toBe(false);
    expect(schema.safeParse([{ request: '', commands: [] }]).success).toBe(false);
    expect(schema.parse([{ request: ' monte ', commands: [] }])).toEqual([{ request: ' monte ', commands: [] }]);
  });

  it('une modification annulée garde sa marque ; une marque autre que true se refuse', () => {
    expect(schema.parse([{ ...edit(), undone: true }, answer])).toEqual([{ ...edit(), undone: true }, answer]);
    expect(schema.safeParse([{ ...edit(), undone: false }]).success).toBe(false);
    expect(schema.safeParse([{ ...edit(), undone: 'yes' }]).success).toBe(false);
    expect(schema.parse([edit()])).toEqual([edit()]);
  });

  it('borne le fil en octets : six écritures pleines ne passent pas, le corps reste sous sa limite', () => {
    const notes = 'x'.repeat(Math.floor(MEMORY_BYTES / 6));
    expect(schema.safeParse(Array.from({ length: 6 }, () => edit(notes))).success).toBe(false);
    expect(schema.safeParse([edit(notes)]).success).toBe(true);
  });

  it('les commandes restent celles du profil : une cible inconnue se refuse avec un schéma strict', () => {
    const strict = memorySchema(z.array(z.object({ command: z.literal('set_tempo') })));
    expect(strict.safeParse([{ request: 'r', commands: [{ command: 'transpose' }] }]).success).toBe(false);
    expect(strict.safeParse([{ request: 'r', commands: [{ command: 'set_tempo' }] }, answer]).success).toBe(true);
  });
});
