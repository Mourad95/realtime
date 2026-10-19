/**
 * Une ligne par jour et par onglet de la feuille Looker (Hub, Transcription,
 * Apprentissage). Portage de `slack-report/sheets.gs`, vérifié par
 * `golden.spec.ts`. Looker lit les colonnes **par position** : une colonne
 * nouvelle s'ajoute en fin d'onglet, jamais au milieu.
 */
import type { Aggregate, HubAggregate, LearningAggregate, TranscriptionAggregate } from './aggregate';

export type Cell = string | number;
export type SheetTab = 'Hub' | 'Transcription' | 'Apprentissage';

/** Une colonne : son en-tête et la valeur qu'elle prend pour un agrégat. */
type Column<A> = readonly [header: string, value: (agg: A) => Cell];

const SHEET_LANGS = ['FR', 'EN', 'ES', 'DE', 'IT', 'PT', 'JA', 'KO', 'ZH'];
// Ajoutées après les colonnes existantes (25/09, ZH-HANT le 09/10).
const SHEET_LANGS_APPENDED = ['NL', 'RU', 'ID', 'HI', 'AR', 'PL', 'TR', 'HE', 'VI', 'ZH-HANT'];
const KNOWN_LANGS = new Set([...SHEET_LANGS, ...SHEET_LANGS_APPENDED]);

/** Cellule vide seulement sans dénominateur ; 0 conversion sur un dénominateur non nul s'écrit 0. */
const sheetRate = (rate: number | null): Cell => rate ?? '';

const signupColumns = (langs: readonly string[]): Column<HubAggregate>[] =>
  langs.map((lang) => [`Inscrits ${lang}`, (hub) => hub.signupsByLang[lang] ?? 0]);

// Toute langue sans colonne : la somme des colonnes de langue égale toujours « Inscrits ».
const otherLangsColumn: Column<HubAggregate> = [
  'Inscrits autres langues',
  ({ signupsByLang }) =>
    Object.keys(signupsByLang)
      .filter((lang) => !KNOWN_LANGS.has(lang))
      .reduce((sum, lang) => sum + signupsByLang[lang], 0),
];

const HUB: Column<HubAggregate>[] = [
  ['Inscrits', (h) => h.signups],
  ...signupColumns(SHEET_LANGS),
  ['Abonnés', (h) => h.subscriptions],
  ['Taux global (%)', (h) => sheetRate(h.rate)],
  ['CA brut', (h) => h.revenue],
  ['Remboursements', (h) => h.refunds],
  ['CA net', (h) => h.net],
  ['Achats unité', (h) => h.oneShot.count],
  ['Montant achats unité', (h) => h.oneShot.amount],
  ['Cartes cadeaux', (h) => h.giftCards.count],
  ['Montant cartes cadeaux', (h) => h.giftCards.amount],
  ...signupColumns(SHEET_LANGS_APPENDED),
  otherLangsColumn,
];

/** Colonnes communes, dans l'ordre où les deux familles les placent après le taux. */
const lifecycle = <A extends TranscriptionAggregate | LearningAggregate>(): Column<A>[] => [
  ['Taux (%)', (a) => sheetRate(a.rate)],
  ['CA', (a) => a.revenue],
  ['Remboursements', (a) => a.refunds],
  ['Désabonnements effectifs', (a) => a.unsubscribes],
  ['Intentions de désinscription', (a) => a.intentions],
  ['Intentions retirées', (a) => a.intentionsWithdrawn],
  ['Essais démarrés', (a) => a.trials.started],
  ['Essais convertis', (a) => a.trials.converted],
];

const TRANSCRIPTION: Column<TranscriptionAggregate>[] = [
  ['Premières utilisations', (t) => t.firstUses],
  ['Abonnés', (t) => t.subscriptions],
  ...lifecycle<TranscriptionAggregate>(),
];

const LEARNING: Column<LearningAggregate>[] = [
  ['Premières utilisations', (l) => l.firstUses.total],
  ['📱', (l) => l.firstUses.mobile],
  ['💻', (l) => l.firstUses.web],
  ['Inconnues', (l) => l.firstUses.unknown],
  ['Abonnés', (l) => l.subscriptions.total],
  ['Web', (l) => l.subscriptions.web],
  ['Apple', (l) => l.subscriptions.apple],
  ['Google', (l) => l.subscriptions.google],
  ...lifecycle<LearningAggregate>(),
  ['Réabonnements', (l) => l.resubscribes.count],
  ['Récupérations', (l) => l.recovered.count],
  ['Échecs rebill', (l) => l.risks.failed_rebill],
  ['On hold', (l) => l.risks.on_hold],
  ['Grace expirée', (l) => l.risks.grace_expired],
  ['Pass Culture', (l) => l.cohorts.pass_culture_signup],
  ['B2B abonnements', (l) => l.cohorts.b2b_subscription],
  ['B2B essais', (l) => l.cohorts.b2b_trial],
];

const headers = <A>(columns: readonly Column<A>[]) => ['Date', ...columns.map(([header]) => header)];
const row = <A>(columns: readonly Column<A>[], agg: A, dateLabel: string): Cell[] => [
  dateLabel,
  ...columns.map(([, value]) => value(agg)),
];

export const SHEET_COLUMNS: Readonly<Record<SheetTab, readonly string[]>> = {
  Hub: headers(HUB),
  Transcription: headers(TRANSCRIPTION),
  Apprentissage: headers(LEARNING),
};

export function sheetRows(agg: Aggregate, dateLabel: string): Record<SheetTab, Cell[]> {
  return {
    Hub: row(HUB, agg.hub, dateLabel),
    Transcription: row(TRANSCRIPTION, agg.transcription, dateLabel),
    Apprentissage: row(LEARNING, agg.learning, dateLabel),
  };
}

/**
 * Cellules d'en-tête à ajouter à droite d'un onglet existant. Seul un en-tête
 * préfixe exact de `columns` se complète : un en-tête divergent (colonne
 * insérée ou renommée) décalerait des colonnes que Looker lit par position.
 */
export function missingHeaderCells(header: readonly string[], columns: readonly string[]): string[] {
  const isPrefix = header.length <= columns.length && header.every((cell, i) => cell === columns[i]);
  if (!isPrefix) throw new Error(`En-tête divergent : ${header.join(' | ')}`);
  return columns.slice(header.length);
}
