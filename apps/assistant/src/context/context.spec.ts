import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTEXT_MAX, contextSchema, renderAssistantContext, type AssistantContextData } from './context';

const golden = JSON.parse(readFileSync(path.join(__dirname, '../../test/fixtures/context/golden.json'), 'utf8')) as { data: AssistantContextData; text: string }[];

const part = (name: string): AssistantContextData['parts'][number] => ({ name, type: 'piano', clefs: ['treble', 'bass'], tab: null, hidden: false });
const base: AssistantContextData = { ...golden[0]!.data, parts: [part('Piano')], selection: null };

describe('contexte', () => {
  it('rend au caractère près le golden du front, et chaque donnée passe le schéma', () => {
    expect(golden.length).toBeGreaterThan(3);
    for (const { data, text } of golden) {
      expect(contextSchema.parse(data)).toEqual(data);
      expect(renderAssistantContext(data)).toBe(text);
    }
  });

  it('tronque les noms longs et coupe les parties au plafond', () => {
    const long = 'x'.repeat(60);
    const data = { ...base, title: long, parts: Array.from({ length: 60 }, (_, index) => part(`${long}${index}`)) };
    const text = renderAssistantContext(data);
    expect(text).toContain(`title: ${'x'.repeat(23)}…`);
    expect(text.length).toBeLessThanOrEqual(CONTEXT_MAX);
    expect(text).toMatch(/\n\+\d+ parts\nselection: none$/);
  });

  it('refuse un champ hors bornes', () => {
    expect(contextSchema.safeParse({ ...base, title: 'x'.repeat(201) }).success).toBe(false);
    expect(contextSchema.safeParse({ ...base, parts: Array.from({ length: 65 }, () => part('p')) }).success).toBe(false);
    expect(contextSchema.safeParse({ ...base, keyFifths: 8 }).success).toBe(false);
  });
});
