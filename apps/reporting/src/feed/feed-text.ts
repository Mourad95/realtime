/**
 * Le texte d'un fait dans #ltm-app-news, au format du webapp Apps Script v57
 * (`apps-scripts-webhooks`, `galaxyconvert/brevo-slack-centralizer.json`
 * § `sendSlackNotification`). La contrainte de format documentée (wiki O21,
 * `08-migration/status.md`) venait de `slack-report`, qui lisait ces messages
 * par regex ; son déclencheur est supprimé depuis T3, le 2026-10-20 (wiki
 * `reporting/README.md`, « État au 2026-10-20 »), et O21 tombe avec lui.
 * `feed-text.spec.ts` rejoue les règles v57 (`test/v57-rules.ts`) sur chaque
 * cas `GOLDEN`, pas sur un texte qui n'y a pas de cas. Un changement de libellé
 * adapte le cas concerné, que `from-facts.spec.ts` lit aussi.
 * L'adresse e-mail en dernière ligne est une décision assumée (19/10).
 *
 * Repris du catalogue du worker hub/mailing
 * (`hub/mailing/src/catalog/account-event-catalog.ts`), dont l'effet Slack
 * disparaît (PR P4-S) : le texte change de maison, il n'est pas dupliqué.
 */
import { own } from '../own';
import type { FeedFact, SubscriptionFact } from './feed-fact';

const APP_EMOJIS: Readonly<Record<string, string>> = {
  PianoConvert: '🎹',
  GuitarConvert: '🎸',
  SingConvert: '🎤',
  BandConvert: '🎼',
  ViolinConvert: '🎻',
  DrumConvert: '🥁',
  SaxConvert: '🎷',
  FluteConvert: '🪈',
  OrganConvert: '⛪',
  TrumpetConvert: '🎺',
  BassConvert: '🪕',
  ScoreConvert: '📄',
  PianoGo: '🎓',
};
const APP_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.keys(APP_EMOJIS).map((name) => [name.toLowerCase(), name]),
);

/** Nom affiché et emoji d'une app ; une app inconnue s'affiche « GalaxyConvert » 🎵, comme v57. */
export function appOf(service: string | undefined) {
  const displayName = own(APP_DISPLAY_NAMES, (service ?? '').trim().toLowerCase()) ?? '';
  return { displayName, emoji: own(APP_EMOJIS, displayName) ?? '🎵', name: displayName || 'GalaxyConvert' };
}

function platformSuffix(platform: 'mobile' | 'web' | undefined): string {
  if (platform === 'mobile') return ' 📱';
  if (platform === 'web') return ' 💻';
  return '';
}

/** Offre et app affichées d'un abonnement ; le rapport les compte sous ces mêmes noms. */
export function subscriptionLabels({ payload }: SubscriptionFact): { offer: string; app?: string } {
  const app = appOf(payload.service);
  const offer = payload.offerLabel ?? payload.offerType.toUpperCase();
  return app.displayName ? { offer, app: app.name } : { offer };
}

function offerText(fact: SubscriptionFact) {
  const { offer, app } = subscriptionLabels(fact);
  return { offer, onApp: app ? `sur *${app}*` : '' };
}

export function feedText(fact: FeedFact, email: string): string {
  const { language } = fact.payload;
  switch (fact.type) {
    case 'account.signed_up':
      return `🎵 Nouvel inscrit *${language}* sur *GalaxyConvert* 🎵\n${email}`;
    case 'app.first_used': {
      const { emoji, name } = appOf(fact.payload.app);
      return `${emoji} Première utilisation *${language}* sur *${name}*${platformSuffix(fact.payload.platform)} ${emoji}\n${email}`;
    }
    case 'subscription.started': {
      const { offer, onApp } = offerText(fact);
      return `💰 Nouveau client *${language}* offre *${offer}* ${onApp} 💰\n${email}`;
    }
    case 'subscription.ended': {
      const { offer, onApp } = offerText(fact);
      return `😞 Désinscrit *${language}* offre *${offer}* ${onApp} 😞\n${email}`;
    }
  }
}
