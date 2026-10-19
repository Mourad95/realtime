'use strict';
/**
 * Régénère les fichiers dorés du rapport à partir de l'Apps Script
 * `slack-report`, référence du portage (`src/report/`) jusqu'à la bascule T3.
 *
 *   node apps/reporting/test/fixtures/golden/generate.cjs <chemin de slack-report>
 *
 * Pour chaque cas : les événements, puis ce que l'Apps Script en tire (agrégat,
 * Block Kit, lignes Sheets). Trois journées réelles de #ltm-app-news (e-mails
 * déjà anonymisés dans `slack-report/test/fixtures/`, seuls les événements
 * sont gardés), un cas synthétique qui passe par chaque branche, un jour vide
 * et un jour à un signal de chaque sorte ; puis les en-têtes des onglets
 * (`../sheet-columns.json`).
 */
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] ?? '');
const { loadGs } = require(path.join(root, 'test', 'loadGs.js'));
const gs = loadGs(['currency.gs', 'text.gs', 'rules.gs', 'events.gs', 'aggregate.gs', 'render.gs', 'sheets.gs']);
const [toEvents, dedupMessages, aggregate, renderReport, sheetRows] = [
  'toEvents', 'dedupMessages', 'aggregate', 'renderReport', 'sheetRows',
].map((name) => gs.get(name));

// Bots du canal, comme `slack-report/test/regression.test.js`.
const BOTS = {
  B05D5B9CAMN: 'galaxyApp', B0B6Y72K6M9: 'galaxyWorkflows',
  B02U4SG5MB8: 'ltmMobileApp', B02V18RNMB2: 'ltmWebApp',
};

function dayEvents(day) {
  const messages = JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', `${day}.json`), 'utf8'));
  return dedupMessages(messages).flatMap((m) => toEvents(m, BOTS));
}

const unrecognized = Array.from({ length: 12 }, (_, i) => ({
  type: 'unrecognized', family: 'hub', bot: 'galaxyWorkflows', excerpt: `Message <${i}> & co`,
}));

// Chaque signal libellé, pour vérifier tout le tableau des libellés (singulier à 1, pluriel à 2).
const SIGNALS = [
  'checkout_expired', 'cart_email_expired', 'dunning', 'payment_canceled',
  'subscription_failed', 'async_failed', 'paused', 'resumed',
];
const transcriptionSignals = (times) => SIGNALS.flatMap((signal) =>
  Array.from({ length: times }, () => ({ type: 'signal', family: 'transcription', signal })));

const SYNTHETIC = [
  { type: 'signup', family: 'hub', lang: 'FR' }, { type: 'signup', family: 'hub', lang: 'CH' },
  { type: 'signup', family: 'hub', lang: 'ZH-HANT' }, { type: 'signup', family: 'hub', lang: 'XX' },
  { type: 'first_use', family: 'transcription', app: 'PianoConvert' },
  { type: 'first_use', family: 'transcription' },
  { type: 'first_use', family: 'learning', app: 'PianoGo', surface: 'mobile' },
  { type: 'first_use', family: 'learning', app: 'PianoGo', surface: 'web' },
  { type: 'first_use', family: 'learning', app: 'PianoGo' },
  { type: 'subscription', family: 'transcription', offer: 'SOLO', app: 'PianoConvert', store: 'web' },
  { type: 'subscription', family: 'transcription', offer: 'GALAXY', store: 'web' },
  { type: 'subscription', family: 'learning', store: 'web' },
  { type: 'subscription', family: 'learning', store: 'apple' },
  { type: 'subscription', family: 'learning', store: 'google' },
  { type: 'unsubscribe', family: 'transcription' }, { type: 'unsubscribe', family: 'transcription' },
  { type: 'unsubscribe', family: 'learning', store: 'mobile' },
  { type: 'revenue', family: 'transcription', kind: 'new', amount: 9.99 },
  { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: 4.5 },
  { type: 'revenue', family: 'learning', kind: 'renewal', amount: 0.1 },
  { type: 'revenue', family: 'learning', kind: 'renewal', amount: 0.2 },
  { type: 'refund', family: 'transcription', amount: 9.99 }, { type: 'refund', family: 'learning', amount: 1 },
  { type: 'refund_reversed', family: 'learning', amount: 5.99 },
  { type: 'resubscribe', family: 'learning', amount: 5.99 }, { type: 'recovered', family: 'learning', amount: 7 },
  { type: 'recovered', family: 'learning' },
  { type: 'trial_start', family: 'transcription' }, { type: 'trial_start', family: 'learning' },
  { type: 'trial_conversion', family: 'transcription' }, { type: 'trial_conversion', family: 'learning' },
  { type: 'trial_conversion', family: 'learning' },
  { type: 'cohort', family: 'learning', cohort: 'pass_culture_signup' },
  { type: 'cohort', family: 'learning', cohort: 'b2b_subscription' },
  { type: 'cohort', family: 'learning', cohort: 'b2b_trial' },
  { type: 'gift_card', family: 'hub', product: 'GalaxyConvert', amount: 20 },
  { type: 'gift_card', family: 'transcription', product: 'PianoConvert', amount: 15 },
  { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: 30 },
  { type: 'gift_card', family: 'learning', product: 'PianoGo' },
  { type: 'signal', family: 'hub', signal: 'dispute' }, { type: 'signal', family: 'hub', signal: 'other' },
  { type: 'signal', family: 'transcription', signal: 'cancel_scheduled' },
  { type: 'signal', family: 'transcription', signal: 'cancel_scheduled' },
  { type: 'signal', family: 'transcription', signal: 'cancel_withdrawn' },
  ...transcriptionSignals(2),
  { type: 'signal', family: 'transcription', signal: 'inconnu' },
  { type: 'signal', family: 'learning', signal: 'cancel_withdrawn' },
  { type: 'signal', family: 'learning', signal: 'paused' },
  { type: 'risk', family: 'learning', risk: 'intention' }, { type: 'risk', family: 'learning', risk: 'failed_rebill' },
  { type: 'risk', family: 'learning', risk: 'on_hold' }, { type: 'risk', family: 'learning', risk: 'grace_expired' },
  { type: 'unconverted', family: 'learning', currency: 'DKK', amount: 839 },
  { type: 'unconverted', family: 'transcription', currency: 'DKK', amount: 1.5 },
  { type: 'unconverted', family: 'transcription', currency: 'VND', amount: 99000 },
  { type: 'ignored', family: 'hub' }, { type: 'inconnu', family: 'hub' },
  ...unrecognized, unrecognized[0],
];

const CASES = [
  { name: '2026-09-02', dateLabel: '02/09/2026', events: dayEvents('2026-09-02') },
  { name: '2026-09-09', dateLabel: '09/09/2026', events: dayEvents('2026-09-09') },
  { name: '2026-09-15', dateLabel: '15/09/2026', events: dayEvents('2026-09-15') },
  { name: 'synthetic', dateLabel: '18/09/2026', dashboardUrl: 'https://lookerstudio.example/x', events: SYNTHETIC },
  { name: 'empty', dateLabel: '19/09/2026', events: [] },
  { name: 'signals-singular', dateLabel: '20/09/2026', events: transcriptionSignals(1) },
];

for (const { name, dateLabel, dashboardUrl, events } of CASES) {
  const agg = aggregate(events);
  const golden = {
    dateLabel, dashboardUrl, events, agg,
    payload: renderReport(agg, { dateLabel, dashboardUrl }), rows: sheetRows(agg, dateLabel),
  };
  fs.writeFileSync(path.join(__dirname, `${name}.json`), `${JSON.stringify(golden, null, 1)}\n`);
}

// En-têtes des onglets : Looker les lit par position, le portage doit les garder à l'identique.
fs.writeFileSync(
  path.join(__dirname, '..', 'sheet-columns.json'),
  `${JSON.stringify(gs.get('SHEET_COLUMNS'), null, 1)}\n`,
);
