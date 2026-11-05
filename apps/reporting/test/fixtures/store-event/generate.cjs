'use strict';
/**
 * Régénère les fichiers dorés du message d'une notification store à partir de
 * `buildPayload` de `hub/api` (`services/slackAppNews.js`), référence du
 * portage (`src/feed/store-event-message.ts`) :
 *
 *   TZ=Europe/Paris node apps/reporting/test/fixtures/store-event/generate.cjs <chemin de hub/api>
 *
 * Pour chaque cas : l'annonce, le fait que `buildStoreFact` en tire (le
 * contrat que le fil lit), puis le message que `buildPayload` en fait ; s'y
 * ajoutent les libellés des motifs de remboursement et la carte de chaque kind
 * de `STORE_EVENT_KINDS`. L'horloge
 * est figée, l'environnement est `prod` (ou `preprod` pour le cas qui le dit).
 * `buildPayload` étiquette la prod `[PROD]` et `env PROD` ; le fil ne le fait
 * plus (retiré du canal le 2026-11-05), le seul écart admis avec cette référence.
 */
const fs = require('node:fs');
const path = require('node:path');

const NOW = new Date('2026-10-20T12:00:00Z');
const api = path.resolve(process.argv[2] ?? '');
Date.now = () => NOW.getTime();
// `config/env.js` exige tous les secrets hors `test` ; `getEnvTag` relit NODE_ENV à chaque appel.
process.env.NODE_ENV = 'test';
const { buildPayload, REFUND_REASON_LABELS, EVENT_META } = require(path.join(api, 'services', 'slackAppNews.js'));
const { buildStoreFact, STORE_EVENT_KINDS } = require(path.join(api, 'services', 'facts', 'storeFacts.ts'));
if (!REFUND_REASON_LABELS) {
  throw new Error(`${api}/services/slackAppNews.js n'exporte pas REFUND_REASON_LABELS : régénérer depuis un hub/api qui contient la PR hub/api 2072 (demande de remboursement Apple)`);
}
if (!EVENT_META?.REFUND_DECLINED || !STORE_EVENT_KINDS?.includes('REFUND_DECLINED')) {
  throw new Error(`${api}/services/slackAppNews.js ne connaît pas REFUND_DECLINED : régénérer depuis un hub/api qui annonce le refus de remboursement Apple`);
}

process.env.NODE_ENV = 'prod';

const RECEIVED = new Date('2026-10-20T08:42:00Z');
const base = (over) => ({
  eventType: 'SUBSCRIBED',
  provider: 'apple',
  sandbox: false,
  subtype: 'INITIAL_BUY',
  user: { id: '6839cf91a2b34d8c5e6f0e2c', email: 'alice@example.com', language: 'fr_FR', isB2b: false },
  subscription: {
    productId: 'latouchemusicalepremium_0923',
    state: 'ACTIVE',
    autoRenewing: true,
    trial: false,
    transactionId: '2000000123456789',
    subscribedAt: new Date('2026-10-17T08:00:00Z'),
    currency: 'EUR',
    priceMillis: 14990,
  },
  brevo: { fromListId: 138, toListId: 139, fromListName: 'FR Freemium', toListName: 'FR Premium' },
  externalEventId: '8f3a2c41-7d29-4e6b-9c1a-2f5b3e8d7c0a',
  receivedAt: RECEIVED,
  ...over,
});

const CASES = [
  ['Apple, nouveau client, liste Brevo 138 → 139', base({})],
  [
    'Google, renouvellement au tarif de repli, purchaseToken long',
    base({
      eventType: 'DID_RENEW',
      provider: 'google',
      subtype: undefined,
      user: { id: '6839cf91a2b34d8c5e6f0e2c', email: 'bob@example.com', language: 'en-GB', isB2b: false },
      subscription: { productId: 'latouchemusicalepremium12', state: 'ACTIVE', autoRenewing: true, purchaseToken: 'x'.repeat(160), subscribedAt: new Date('2025-01-02T00:00:00Z') },
      brevo: undefined,
      externalEventId: 'gpa-5521',
    }),
  ],
  [
    'Apple, désinscription d’un compte B2B école (rouge)',
    base({ eventType: 'EXPIRED', subtype: 'VOLUNTARY', user: { id: '6839cf91a2b34d8c5e6f0e2c', email: 'prof@ecole.fr', language: 'fr', isB2b: true, garUai: '0750001A' }, brevo: undefined }),
  ],
  [
    'Google sandbox, remboursement B2B sans UAI (orange), essai',
    base({ eventType: 'REFUND', provider: 'google', sandbox: true, subtype: undefined, user: { id: '6839cf91a2b34d8c5e6f0e2c', email: 'c@d.fr', language: 'es_MX', isB2b: true }, subscription: { productId: 'latouchemusicalepremium6_0923', trial: true, currency: 'MXN', priceMillis: 1199000, purchaseToken: 'tok-short' }, brevo: undefined }),
  ],
  [
    'Apple, essai sans montant ni compte résolu, auto-renew coupé',
    base({ eventType: 'TRIAL_START', user: { id: '5f1d7f3e9b1c2a0012345678', email: null, language: null, isB2b: false }, subscription: { productId: 'produit-inconnu', trial: true, autoRenewing: false, transactionId: 'tx-1' }, brevo: { toListId: 140, toListName: 'FR Essai' }, subscribedAt: undefined }),
  ],
  [
    'Apple, révocation : retrait de liste, produit absent',
    base({ eventType: 'REVOKE', subtype: undefined, subscription: { state: 'REVOKED' }, brevo: { fromListId: 139, fromListName: 'FR Premium' } }),
  ],
  ['Apple, échec de rebill, abonné depuis plus d’un an', base({ eventType: 'DID_FAIL_TO_RENEW', subscription: { productId: 'latouchemusicalepremium', state: 'IN_GRACE_PERIOD', autoRenewing: true, transactionId: 'abc', currency: 'USD', priceMillis: 9990, subscribedAt: new Date('2024-03-01T00:00:00Z') }, brevo: undefined })],
  [
    'Apple, demande de remboursement (orange) : achat non voulu, abonnement intact',
    base({ eventType: 'REFUND_REQUESTED', subtype: undefined, refundReason: 'UNINTENDED_PURCHASE', subscription: { productId: 'latouchemusicalepremium12_0923', state: 'ACTIVE', autoRenewing: true, transactionId: '2000000987654321', currency: 'EUR', priceMillis: 89990, subscribedAt: new Date('2026-10-01T17:08:58Z') }, brevo: undefined }),
  ],
  [
    'Apple, refus de remboursement (vert) : abonnement intact',
    base({ eventType: 'REFUND_DECLINED', subtype: undefined, subscription: { productId: 'latouchemusicalepremium12_0923', state: 'ACTIVE', autoRenewing: true, transactionId: '2000000987654321', currency: 'EUR', priceMillis: 89990, subscribedAt: new Date('2026-10-01T17:08:58Z') }, brevo: undefined }),
  ],
  ['Apple, caractères Slack à échapper dans l’UAI', base({ eventType: 'EXPIRED', user: { id: '6839cf91a2b34d8c5e6f0e2c', email: 'a&b<c>@d.fr', language: 'fr_FR', isB2b: true, garUai: 'A&B<1>' }, brevo: undefined })],
];

const withoutProdTag = (payload) =>
  JSON.parse(JSON.stringify(payload).replaceAll('[PROD] ', '').replaceAll(' · env PROD', ''));

const out = CASES.map(([name, event]) => {
  const fact = buildStoreFact({ type: 'store.event', announcement: event, occurredAt: RECEIVED });
  return { name, envTag: 'PROD', email: event.user.email ?? null, recordedAt: RECEIVED.toISOString(), fact, expected: withoutProdTag(buildPayload(event)) };
});
// Même annonce en préprod : l'étiquette vient de l'environnement, pas du fait.
process.env.NODE_ENV = 'preprod';
const pre = base({ eventType: 'DID_RENEW', subtype: undefined, brevo: undefined });
const preFact = buildStoreFact({ type: 'store.event', announcement: pre, occurredAt: RECEIVED });
out.push({ name: 'Apple, renouvellement en préprod', envTag: 'PREPROD', email: pre.user.email, recordedAt: RECEIVED.toISOString(), fact: preFact, expected: JSON.parse(JSON.stringify(buildPayload(pre))) });

// La carte de chaque kind que hub/api peut écrire ; `null` = le repli de `buildPayload`.
const storeEventMeta = Object.fromEntries(STORE_EVENT_KINDS.map((kind) => [kind, EVENT_META[kind] ?? null]));
fs.writeFileSync(path.join(__dirname, 'golden.json'), `${JSON.stringify({ now: NOW.toISOString(), refundReasonLabels: REFUND_REASON_LABELS, storeEventMeta, cases: out }, null, 2)}\n`);
console.log(`${out.length} cas écrits`);
