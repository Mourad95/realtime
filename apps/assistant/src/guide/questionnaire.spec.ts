import { describe, expect, it } from 'vitest';
import { choicesOf, mergeSlots, nextStep, QUESTIONNAIRE, slotsSchema, type Slots } from './questionnaire';

const ask = (question: string, choices?: readonly string[]) => ({ kind: 'ask', question, choices: choices ?? QUESTIONNAIRE[question as keyof typeof QUESTIONNAIRE] });

describe('nextStep : ordre strict résultat → source → contenu → mode', () => {
  it('rien de connu : on demande d’abord le résultat voulu', () => {
    expect(nextStep({})).toEqual(ask('target'));
  });

  it('une source ou un contenu connus ne sautent jamais la question du résultat', () => {
    expect(nextStep({ source: 'youtube', content: 'mixed', mode: 'extraction' })).toEqual(ask('target'));
  });

  it('résultat connu : la source, puis le contenu, puis le mode', () => {
    expect(nextStep({ target: 'pianoconvert' })).toEqual(ask('source'));
    expect(nextStep({ target: 'pianoconvert', source: 'tiktok' })).toEqual(ask('content'));
    expect(nextStep({ target: 'pianoconvert', source: 'file', content: 'mixed' })).toEqual(ask('mode'));
  });

  it('seul dans l’audio : transcription, sans question de mode', () => {
    expect(nextStep({ target: 'guitarconvert', source: 'record', content: 'alone' })).toEqual({ kind: 'route', route: { app: 'guitarconvert', source: 'record', mode: 'transcription' } });
  });

  it('avec d’autres : le mode choisi (arrangement ou extraction)', () => {
    expect(nextStep({ target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'arrangement' })).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'youtube', mode: 'arrangement' } });
    expect(nextStep({ target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'extraction' })).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'youtube', mode: 'extraction' } });
  });

  it('absent de l’audio : rien à extraire, arrangement', () => {
    expect(nextStep({ target: 'pianoconvert', source: 'file', content: 'absent' })).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'file', mode: 'arrangement' } });
  });

  it('un lien TikTok passe par l’étape du lien (source youtube du tunnel)', () => {
    expect(nextStep({ target: 'pianoconvert', source: 'tiktok', content: 'alone' })).toEqual({ kind: 'route', route: { app: 'pianoconvert', source: 'youtube', mode: 'transcription' } });
  });

  it('BandConvert (une portée par instrument) : ni contenu ni mode', () => {
    expect(nextStep({ target: 'bandconvert', source: 'youtube' })).toEqual({ kind: 'route', route: { app: 'bandconvert', source: 'youtube', mode: 'transcription' } });
  });

  it('ScoreConvert part d’une partition en fichier : aucune question après le résultat', () => {
    expect(nextStep({ target: 'scoreconvert' })).toEqual({ kind: 'route', route: { app: 'scoreconvert', source: 'file', mode: 'transcription' } });
  });

  it('DrumConvert : seule ou avec d’autres, jamais absente ; avec d’autres → extraction', () => {
    expect(nextStep({ target: 'drumconvert', source: 'youtube' })).toEqual(ask('content', ['alone', 'mixed']));
    expect(nextStep({ target: 'drumconvert', source: 'youtube', content: 'mixed' })).toEqual({ kind: 'route', route: { app: 'drumconvert', source: 'youtube', mode: 'extraction' } });
    expect(nextStep({ target: 'drumconvert', source: 'youtube', content: 'alone' })).toEqual({ kind: 'route', route: { app: 'drumconvert', source: 'youtube', mode: 'transcription' } });
  });

  it('un contenu incohérent avec le résultat est reposé', () => {
    expect(nextStep({ target: 'drumconvert', source: 'youtube', content: 'absent' })).toEqual(ask('content', ['alone', 'mixed']));
  });
});

describe('choicesOf', () => {
  it('le résultat : les douze apps, piano et guitare d’abord', () => {
    expect(choicesOf('target', {})).toHaveLength(12);
    expect(choicesOf('target', {}).slice(0, 4)).toEqual(['pianoconvert', 'guitarconvert', 'bandconvert', 'drumconvert']);
  });

  it('la source : YouTube, TikTok, fichier, enregistrement', () => {
    expect(choicesOf('source', {})).toEqual(['youtube', 'tiktok', 'file', 'record']);
  });

  it('le mode : arrangement ou extraction, rien d’autre', () => {
    expect(choicesOf('mode', { target: 'pianoconvert' })).toEqual(['arrangement', 'extraction']);
  });
});

describe('mergeSlots : réponses, puis ce que dit la demande, puis la puce cliquée', () => {
  it('la puce l’emporte sur la demande, la demande sur les réponses', () => {
    expect(mergeSlots({ target: 'pianoconvert' }, { target: 'guitarconvert' }, { question: 'target', choice: 'bassconvert' })).toEqual({ target: 'bassconvert' });
    expect(mergeSlots({ source: 'file' }, { source: 'youtube' })).toEqual({ source: 'youtube' });
  });

  it('« reset » efface une valeur dite à tort ; « unknown » ne change rien', () => {
    expect(mergeSlots({ target: 'guitarconvert', source: 'file' }, { target: 'reset', source: 'unknown' })).toEqual({ source: 'file' });
  });

  it('changer d’instrument efface le contenu et le mode, qui portaient sur l’ancien', () => {
    expect(mergeSlots({ target: 'pianoconvert', source: 'youtube', content: 'alone', mode: 'extraction' }, undefined, { question: 'target', choice: 'guitarconvert' })).toEqual({ target: 'guitarconvert', source: 'youtube' });
  });

  it('changer de contenu efface le mode', () => {
    expect(mergeSlots({ target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'extraction' }, { content: 'alone' })).toEqual({ target: 'pianoconvert', source: 'youtube', content: 'alone' });
  });

  it('une première réponse garde ce qui a été dit avant elle', () => {
    expect(mergeSlots({ target: 'pianoconvert', source: 'youtube', mode: 'extraction' }, undefined, { question: 'content', choice: 'mixed' })).toEqual({ target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'extraction' });
    expect(mergeSlots({ source: 'file', mode: 'arrangement' }, { target: 'guitarconvert' })).toEqual({ target: 'guitarconvert', source: 'file', mode: 'arrangement' });
  });

  it('un contenu dit avant l’instrument se repose : il ne disait pas si cet instrument joue', () => {
    expect(mergeSlots({ source: 'file', content: 'mixed', mode: 'arrangement' }, undefined, { question: 'target', choice: 'guitarconvert' })).toEqual({ target: 'guitarconvert', source: 'file', mode: 'arrangement' });
    expect(nextStep(mergeSlots({ source: 'youtube', content: 'mixed' }, { target: 'guitarconvert' }))).toEqual(ask('content'));
  });

  it('un mode que le contenu impose ne reste pas dans les réponses', () => {
    expect(mergeSlots({ target: 'pianoconvert', source: 'file' }, { content: 'alone', mode: 'extraction' })).toEqual({ target: 'pianoconvert', source: 'file', content: 'alone' });
    expect(mergeSlots({ target: 'drumconvert', source: 'youtube' }, { content: 'mixed', mode: 'arrangement' })).toEqual({ target: 'drumconvert', source: 'youtube', content: 'mixed' });
  });

  it('redire la même valeur ne remet rien à zéro', () => {
    const slots: Slots = { target: 'pianoconvert', source: 'youtube', content: 'mixed', mode: 'extraction' };
    expect(mergeSlots(slots, { target: 'pianoconvert' })).toEqual(slots);
  });
});

describe('slotsSchema', () => {
  it('ne garde que les valeurs du vocabulaire fermé', () => {
    expect(slotsSchema.parse({ target: 'pianoconvert', source: 'vimeo', content: 'alone', mode: 'transcription', extra: 1 })).toEqual({ target: 'pianoconvert', content: 'alone' });
    expect(slotsSchema.parse('x')).toBeUndefined();
    expect(slotsSchema.parse({})).toBeUndefined();
  });
});
