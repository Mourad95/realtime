import { describe, expect, it } from 'vitest';
import { parseFeedFact, type FeedFact } from './feed-fact';
import { appOf, feedText } from './feed-text';

/*
 * Le lecteur du fil jusqu'à T3 : les règles `galaxyApp` de slack-report,
 * recopiées de `slack-report/rules.gs` au commit a5054d5 (`LANG`,
 * `familyOfApp`, `hubSubscriptionEvent`, entrées `galaxyApp` de `RULES`),
 * `normalizeText` de `text.gs` et le filtre préprod de `toEvents` (`events.gs`).
 * Si slack-report change, ces copies se mettent à jour avec lui.
 */
const LANG = '([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)';

function familyOfApp(app: string | undefined) {
  return /^pianogo$/i.test(String(app || '')) ? 'learning' : 'transcription';
}

function hubSubscriptionEvent(type: string) {
  return (m: RegExpMatchArray) => ({
    type,
    family: familyOfApp(m[3]),
    lang: m[1].toUpperCase(),
    offer: m[2].trim().toUpperCase(),
    ...(m[3] ? { app: m[3] } : {}),
    store: 'web',
  });
}

const RULES: { pattern: RegExp; build: (m: RegExpMatchArray) => object }[] = [
  {
    pattern: new RegExp(`Nouvel inscrit ${LANG} sur GalaxyConvert\\b`, 'i'),
    build: (m) => ({ type: 'signup', family: 'hub', lang: m[1].toUpperCase() }),
  },
  {
    pattern: new RegExp(`Nouvel inscrit ${LANG} sur (?!GalaxyConvert\\b)([A-Za-z]+)`, 'i'),
    build: (m) => ({ type: 'signup', family: 'hub', lang: m[1].toUpperCase(), app: m[2], legacy: true }),
  },
  {
    pattern: new RegExp(`Première utilisation ${LANG} sur ([A-Za-z]+)(?:\\s*(📱|💻|:iphone:|:computer:))?`, 'i'),
    build: (m) => {
      const family = familyOfApp(m[2]);
      const event = { type: 'first_use', family, lang: m[1].toUpperCase(), app: m[2] };
      if (family !== 'learning') return event;
      const surface = /📱|iphone/.test(m[3] || '') ? 'mobile' : /💻|computer/.test(m[3] || '') ? 'web' : 'unknown';
      return { ...event, surface };
    },
  },
  {
    pattern: new RegExp(`Nouveau client ${LANG} offre (.+?)(?:\\s+sur\\s+([A-Za-z]+))?\\s*(?:💰|:moneybag:|\\n|$)`, 'i'),
    build: hubSubscriptionEvent('subscription'),
  },
  {
    pattern: new RegExp(`Désinscrit ${LANG} offre (.+?)(?:\\s+sur\\s+([A-Za-z]+))?\\s*(?:😞|:disappointed:|\\n|$)`, 'i'),
    build: hubSubscriptionEvent('unsubscribe'),
  },
];

function reportEvents(text: string): object[] {
  const normalized = text.replace(/\*/g, '').replace(/\u00A0/g, ' ');
  if (/\[preprod\]/i.test(normalized)) return [{ type: 'ignored', family: 'hub' }];
  return RULES.flatMap(({ pattern, build }) => {
    const match = normalized.match(pattern);
    return match ? [build(match)] : [];
  });
}

const USER = '0123456789abcdef01234567';
const AT = new Date('2026-10-19T10:00:00Z');

function fact(type: FeedFact['type'], payload: Record<string, unknown>): FeedFact {
  const parsed = parseFeedFact({ _id: `${type}:x`, type, occurredAt: AT, recordedAt: AT, payload: { userId: USER, ...payload } });
  if (!parsed) throw new Error(`fixture hors contrat : ${type}`);
  return parsed;
}

const GOLDEN: { name: string; fact: FeedFact; text: string; events: object[] }[] = [
  {
    name: 'inscription',
    fact: fact('account.signed_up', { language: 'FR' }),
    text: '🎵 Nouvel inscrit *FR* sur *GalaxyConvert* 🎵\na@b.fr',
    events: [{ type: 'signup', family: 'hub', lang: 'FR' }],
  },
  {
    name: 'inscription, langue à sous-étiquette',
    fact: fact('account.signed_up', { language: 'ZH-HANT' }),
    text: '🎵 Nouvel inscrit *ZH-HANT* sur *GalaxyConvert* 🎵\na@b.fr',
    events: [{ type: 'signup', family: 'hub', lang: 'ZH-HANT' }],
  },
  {
    name: 'première utilisation, app de transcription',
    fact: fact('app.first_used', { language: 'EN', app: 'guitarconvert' }),
    text: '🎸 Première utilisation *EN* sur *GuitarConvert* 🎸\na@b.fr',
    events: [{ type: 'first_use', family: 'transcription', lang: 'EN', app: 'GuitarConvert' }],
  },
  {
    name: 'première utilisation PianoGo sur mobile',
    fact: fact('app.first_used', { language: 'DE', app: 'PianoGo', platform: 'mobile' }),
    text: '🎓 Première utilisation *DE* sur *PianoGo* 📱 🎓\na@b.fr',
    events: [{ type: 'first_use', family: 'learning', lang: 'DE', app: 'PianoGo', surface: 'mobile' }],
  },
  {
    name: 'première utilisation PianoGo sur le web',
    fact: fact('app.first_used', { language: 'IT', app: 'PianoGo', platform: 'web' }),
    text: '🎓 Première utilisation *IT* sur *PianoGo* 💻 🎓\na@b.fr',
    events: [{ type: 'first_use', family: 'learning', lang: 'IT', app: 'PianoGo', surface: 'web' }],
  },
  {
    name: 'première utilisation, app inconnue',
    fact: fact('app.first_used', { language: 'FR', app: 'NewConvert' }),
    text: '🎵 Première utilisation *FR* sur *GalaxyConvert* 🎵\na@b.fr',
    events: [{ type: 'first_use', family: 'transcription', lang: 'FR', app: 'GalaxyConvert' }],
  },
  {
    name: 'nouveau client solo sur une app',
    fact: fact('subscription.started', { language: 'FR', offerType: 'solo', service: 'PianoConvert' }),
    text: '💰 Nouveau client *FR* offre *SOLO* sur *PianoConvert* 💰\na@b.fr',
    events: [{ type: 'subscription', family: 'transcription', lang: 'FR', offer: 'SOLO', app: 'PianoConvert', store: 'web' }],
  },
  {
    name: 'nouveau client galaxy sans app',
    fact: fact('subscription.started', { language: 'ES', offerType: 'galaxy' }),
    text: '💰 Nouveau client *ES* offre *GALAXY*  💰\na@b.fr',
    events: [{ type: 'subscription', family: 'transcription', lang: 'ES', offer: 'GALAXY', store: 'web' }],
  },
  {
    name: 'nouveau client PianoGo, libellé d’offre à espaces',
    fact: fact('subscription.started', { language: 'FR', offerType: 'solo', service: 'pianogo', offerLabel: 'Premium Annuel' }),
    text: '💰 Nouveau client *FR* offre *Premium Annuel* sur *PianoGo* 💰\na@b.fr',
    events: [{ type: 'subscription', family: 'learning', lang: 'FR', offer: 'PREMIUM ANNUEL', app: 'PianoGo', store: 'web' }],
  },
  {
    name: 'désinscrit universe',
    fact: fact('subscription.ended', { language: 'PT', offerType: 'universe', reason: 'canceled' }),
    text: '😞 Désinscrit *PT* offre *UNIVERSE*  😞\na@b.fr',
    events: [{ type: 'unsubscribe', family: 'transcription', lang: 'PT', offer: 'UNIVERSE', store: 'web' }],
  },
  {
    name: 'désinscrit solo sur une app',
    fact: fact('subscription.ended', { language: 'FR', offerType: 'solo', service: 'DrumConvert', reason: 'canceled' }),
    text: '😞 Désinscrit *FR* offre *SOLO* sur *DrumConvert* 😞\na@b.fr',
    events: [{ type: 'unsubscribe', family: 'transcription', lang: 'FR', offer: 'SOLO', app: 'DrumConvert', store: 'web' }],
  },
];

describe('feedText, format v57', () => {
  it.each(GOLDEN)('$name : texte exact', ({ fact: f, text }) => {
    expect(feedText(f, 'a@b.fr')).toBe(text);
  });

  it.each(GOLDEN)('$name : slack-report en tire exactement l’événement attendu', ({ fact: f, events }) => {
    expect(reportEvents(feedText(f, 'a@b.fr'))).toEqual(events);
  });

  it('le préfixe préprod fait ignorer le message par le rapport', () => {
    expect(reportEvents(`[PREPROD] ${feedText(GOLDEN[0].fact, 'a@b.fr')}`)).toEqual([{ type: 'ignored', family: 'hub' }]);
  });
});

describe('appOf', () => {
  it('reconnaît une app quelle que soit la casse et les espaces', () => {
    expect(appOf(' scoreconvert ')).toEqual({ displayName: 'ScoreConvert', emoji: '📄', name: 'ScoreConvert' });
  });

  it('une app absente s’affiche GalaxyConvert', () => {
    expect(appOf(undefined)).toEqual({ displayName: '', emoji: '🎵', name: 'GalaxyConvert' });
  });
});
