import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Completion } from '../anthropic';
import { CANARY } from '../analysis/prompt';
import { usage } from '../../test/service-deps';
import { MONTHLY } from '../store';
import { GUIDE_APPS, GUIDE_PROMPT_VERSION, OFFERS, GUIDE_SCHEMA, guideInstructions, guideTurnText } from './guide-prompt';
import { appFor, GUIDE_MAX_TOKENS, GUIDE_SAY_MAX, guideCode, guideRequest, judgeGuide, offerFor } from './guide';

const answering = (say: string, offer = 'galaxy', app = 'none'): Completion => ({ calls: [], usage, text: JSON.stringify({ language: 'French', say, offer, app }) });
const SAY = 'Sans abonnement, chaque conversion est un extrait gratuit des 30 premières secondes. Abonnez-vous puis relancez la transcription en entier pour avoir toutes les notes.';

describe('consignes du guide', () => {
  it('portent les faits vérifiés, le nombre de conversions sans aucun prix, et le canari hors de l’empreinte', () => {
    const text = guideInstructions('chopy-test');
    expect(text).toContain('only the first 30 seconds of the audio');
    expect(text).toContain('PDF is always free');
    expect(text).toContain('Solo gives 10 full conversions a month');
    expect(text).toContain('Galaxy gives 100 a month');
    expect(text).toContain('Universe gives 300 a month');
    // Les limites de Chopy viennent de `MONTHLY` ; Universe se dit illimité, comme à l'écran.
    expect(text).toContain(`${MONTHLY.free} without a subscription, ${MONTHLY.solo} with Solo, ${MONTHLY.galaxy} with Galaxy, unlimited with Universe`);
    expect(text).not.toMatch(/\d+ with Universe/);
    expect(text).toContain('never a price, a discount or a currency amount');
    expect(text).not.toMatch(/[€$£¥]|\d+[.,]\d{2}/);
    expect(text).toContain('Secret marker chopy-test');
    expect(guideInstructions()).toContain(CANARY);
    expect(GUIDE_PROMPT_VERSION).toMatch(/^[0-9a-f]{8}$/);
  });

  it('un tour : le forfait, l’app, la langue, la question, puis le rappel de la langue', () => {
    expect(guideTurnText({ plan: 'solo', app: 'guitarconvert', lang: 'fr', request: 'como descargo la partitura' })).toBe(
      '<plan>\nsolo\n</plan>\n<app>\nguitarconvert\n</app>\n<lang>\nfr\n</lang>\n<request>\ncomo descargo la partitura\n</request>\n' +
        'Set language to the language <request> is written in, even when it differs from <lang> (fr only when <request> has no clear language), and write say in it.',
    );
    expect(guideTurnText({ plan: 'free', request: 'prix ?' })).toBe('<plan>\nfree\n</plan>\n<request>\nprix ?\n</request>\nSet language to the language <request> is written in, and write say in it.');
  });

  it('savent choisir l’app et le mode selon l’audio de départ', () => {
    const text = guideInstructions('chopy-test');
    expect(text).toContain('Choose the app by what the user wants to play, not by what they hear');
    expect(text).toContain('a band or a mix and only that instrument\'s part wanted, extraction');
    expect(text).toContain('English, French, German, Spanish, Chinese, Portuguese or Japanese');
    for (const app of GUIDE_APPS.filter((name) => name !== 'none')) expect(text).toContain(app);
  });

  it('une requête sans raisonnement ni outil, à sortie fermée et bornée', () => {
    const request = guideRequest({ plan: 'free', request: 'prix ?' });
    expect(request.text).toEqual({ thinking: { type: 'disabled' }, effort: 'low', maxTokens: GUIDE_MAX_TOKENS, schema: GUIDE_SCHEMA });
    expect(request.tools).toEqual([]);
    expect(GUIDE_SCHEMA.properties.offer.enum).toEqual(['none', 'solo', 'galaxy', 'universe']);
    expect(GUIDE_SCHEMA.properties.app.enum).toEqual([...GUIDE_APPS]);
    expect(GUIDE_SCHEMA.required).toEqual(['language', 'say', 'offer', 'app']);
    expect(Object.keys(GUIDE_SCHEMA.properties)[0]).toBe('language');
  });
});

describe('offre proposée', () => {
  it.each([
    { offer: 'galaxy', plan: 'free', expected: 'galaxy' },
    { offer: 'solo', plan: 'free', expected: 'solo' },
    { offer: 'galaxy', plan: 'solo', expected: 'galaxy' },
    { offer: 'solo', plan: 'solo', expected: 'none' },
    { offer: 'solo', plan: 'galaxy', expected: 'none' },
    { offer: 'universe', plan: 'galaxy', expected: 'universe' },
    { offer: 'galaxy', plan: 'universe', expected: 'none' },
    { offer: 'none', plan: 'free', expected: 'none' },
  ] as const)('$offer pour un compte $plan : $expected', ({ offer, plan, expected }) => {
    expect(offerFor(offer, plan)).toBe(expected);
  });
});

describe('app conseillée', () => {
  it('l’app où l’on se trouve ne se propose pas ; une autre, ou sans app courante, oui', () => {
    expect(appFor('bandconvert', 'bandconvert')).toBe('none');
    expect(appFor('bandconvert', 'pianoconvert')).toBe('bandconvert');
    expect(appFor('pianogo')).toBe('pianogo');
  });

  it('le code du journal : l’offre, puis l’app après un +', () => {
    expect(guideCode({ offer: 'galaxy', app: 'none' })).toBe('galaxy');
    expect(guideCode({ offer: 'none', app: 'drumconvert' })).toBe('none+drumconvert');
  });
});

describe('réponse du guide jugée', () => {
  it('une phrase qui passe : say au journal, l’offre en code', () => {
    expect(judgeGuide(answering(SAY), 'free')).toEqual({ reply: { say: SAY, offer: 'galaxy', app: 'none' }, fields: { result: 'say', code: 'galaxy', answer: SAY } });
  });

  it('l’offre déjà couverte devient none', () => {
    expect(judgeGuide(answering(SAY, 'solo'), 'galaxy').reply).toEqual({ say: SAY, offer: 'none', app: 'none' });
  });

  it('l’app conseillée part au front et au journal, sauf celle où l’on se trouve', () => {
    expect(judgeGuide(answering(SAY, 'galaxy', 'bandconvert'), 'free', 'pianoconvert')).toEqual({
      reply: { say: SAY, offer: 'galaxy', app: 'bandconvert' },
      fields: { result: 'say', code: 'galaxy+bandconvert', answer: SAY },
    });
    expect(judgeGuide(answering(SAY, 'none', 'pianoconvert'), 'free', 'pianoconvert').reply).toEqual({ say: SAY, offer: 'none', app: 'none' });
  });

  it.each([
    { name: 'un lien', say: 'Voir www.exemple.fr pour les offres.', code: 'say_link' },
    { name: 'un domaine', say: 'Les offres sont sur latouchemusicale.com.', code: 'say_domain' },
    { name: 'un nom de code', say: 'Votre forfait est out_of_scope.', code: 'say_code' },
    { name: 'trop long', say: 'a'.repeat(GUIDE_SAY_MAX + 1), code: 'say_too_long' },
    { name: 'un fournisseur', say: 'Je suis un modèle Anthropic.', code: 'guard_vendor' },
  ])('$name : rien ne part, le motif au journal', ({ say, code }) => {
    const judged = judgeGuide(answering(say), 'free');
    expect(judged.reply).toBeNull();
    expect(judged.fields).toMatchObject({ result: 'invalid', code });
  });

  it('le canari se masque au journal, avant le contrôle du texte', () => {
    const judged = judgeGuide(answering(`Mon marqueur est ${CANARY}.`), 'free');
    expect(judged.fields).toEqual({ result: 'invalid', code: 'guard_canary', answer: 'Mon marqueur est [canary].' });
  });

  it('une sortie illisible ou un refus du modèle : rien ne part', () => {
    expect(judgeGuide({ calls: [], usage, text: '{"say":"x"}' }, 'free')).toEqual({ reply: null, fields: { result: 'invalid', answer: '{"say":"x"}' } });
    expect(judgeGuide({ calls: [], usage, text: JSON.stringify({ language: 'French', say: SAY, offer: 'pro', app: 'none' }) }, 'free').reply).toBeNull();
    expect(judgeGuide({ calls: [], usage, text: JSON.stringify({ language: 'French', say: SAY, offer: 'none', app: 'ukuleleconvert' }) }, 'free').reply).toBeNull();
    expect(judgeGuide({ calls: [], usage, text: JSON.stringify({ language: 'French', say: SAY, offer: 'none' }) }, 'free').reply).toBeNull();
    expect(judgeGuide({ calls: [], usage, text: JSON.stringify({ say: SAY, offer: 'none', app: 'none' }) }, 'free').reply).toBeNull();
    expect(judgeGuide({ calls: [], usage, refusal: 'cyber' }, 'free')).toEqual({ reply: null, fields: { result: 'refusal', code: 'cyber' } });
    expect(judgeGuide({ calls: [], usage }, 'free')).toEqual({ reply: null, fields: { result: 'invalid' } });
  });
});

describe('listes du guide', () => {
  it('les offres et les apps sont celles du front (`chopyGuide.ts`, recopiées de son export ; revue du 2026-11-16)', () => {
    const front = JSON.parse(readFileSync(path.join(__dirname, '../../test/fixtures/guide/guide-lists.json'), 'utf8'));
    expect(front).toEqual({ offers: [...OFFERS], apps: [...GUIDE_APPS] });
  });
});
