import { describe, expect, it } from 'vitest';
import { answerSchema, answersSchema, ASK_VOCAB, linkSchema, modesOf, pageSchema, ROUTE_APPS, STEP_IDS } from './context';

describe('pageSchema', () => {
  it('une page valide passe telle quelle', () => {
    expect(pageSchema.parse({ kind: 'convert', app: 'pianoconvert', step: 'transcription-mode' })).toEqual({ kind: 'convert', app: 'pianoconvert', step: 'transcription-mode' });
    expect(pageSchema.parse({ kind: 'offers' })).toEqual({ kind: 'offers' });
  });

  it('une valeur inconnue devient absente, jamais une URL ni un texte libre', () => {
    expect(pageSchema.parse({ kind: 'convert', app: 'inconnue', step: 'https://x' })).toEqual({ kind: 'convert' });
    expect(pageSchema.parse({ kind: 'secret' })).toBeUndefined();
    expect(pageSchema.parse('https://evil')).toBeUndefined();
    expect(pageSchema.parse(null)).toBeUndefined();
  });

  it('onze étapes fermées, douze apps', () => {
    expect(STEP_IDS).toHaveLength(11);
    expect(ROUTE_APPS).toHaveLength(12);
  });
});

describe('linkSchema', () => {
  it('titre et auteur bornés ; le reste est écarté', () => {
    const parsed = linkSchema.parse({ title: 'x'.repeat(500), author: 'Ada', url: 'https://x' });
    expect(parsed).toEqual({ title: 'x'.repeat(120), author: 'Ada' });
  });

  it('forme invalide ou vide : absent', () => {
    expect(linkSchema.parse(42)).toBeUndefined();
    expect(linkSchema.parse({})).toBeUndefined();
    expect(linkSchema.parse({ title: '  ' })).toBeUndefined();
  });
});

describe('answers', () => {
  it('answer : question et choix du vocabulaire fermé, sinon absente', () => {
    expect(answerSchema.parse({ question: 'format', choice: 'midi' })).toEqual({ question: 'format', choice: 'midi' });
    expect(answerSchema.parse({ question: 'format', choice: 'band' })).toBeUndefined();
    expect(answerSchema.parse({ question: 'x', choice: 'midi' })).toBeUndefined();
  });

  it('answers : seuls les choix valides restent', () => {
    expect(answersSchema.parse({ format: 'pdf', content: 'nope', level: 'complete', extra: 1 })).toEqual({ format: 'pdf', level: 'complete' });
    expect(answersSchema.parse(7)).toBeUndefined();
  });

  it('vocabulaire fermé : trois questions', () => {
    expect(Object.keys(ASK_VOCAB)).toEqual(['format', 'content', 'level']);
  });
});

describe('modesOf', () => {
  it('bandconvert : transcription seule ; drumconvert : transcription et extraction ; scoreconvert : transcription (neutre) ; les autres : trois', () => {
    expect(modesOf('bandconvert')).toEqual(['transcription']);
    expect(modesOf('drumconvert')).toEqual(['transcription', 'extraction']);
    expect(modesOf('scoreconvert')).toEqual(['transcription']);
    expect(modesOf('pianoconvert')).toEqual(['transcription', 'extraction', 'arrangement']);
    expect(modesOf('singconvert')).toEqual(['transcription', 'extraction', 'arrangement']);
  });
});
