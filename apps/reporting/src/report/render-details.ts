/**
 * Le détail sous chaque tableau (blocs `context`) et les lignes de contrôle
 * de fin de message. Une ligne sans rien à dire n'apparaît pas.
 */
import type { AmountCounter, Aggregate, LearningAggregate, TranscriptionAggregate, UnrecognizedEntry } from './aggregate';
import { own } from '../own';
import { NBSP, breakdown, compact, escapeMrkdwn, fmtDecimal, fmtEur, plural, signalsList, topEntries } from './render-format';

// En mots : les emojis 📱 💻 🍏 🤖 se lisaient mal sans légende (essai I, 2026-12-01).
const FIRST_USE_SURFACES = { mobile: 'mobile', web: 'web', unknown: 'inconnu' } as const;
const STORES = { web: 'web', apple: 'iOS', google: 'Android' } as const;
const ORPHAN_STORES = { apple: 'iOS', google: 'Android' } as const;

/** « *Libellé* : a | b », parties vides retirées ; `null` sans partie. */
function line(label: string, parts: readonly string[]): string | null {
  const shown = parts.filter(Boolean);
  return shown.length ? `*${label}* : ${shown.join(' | ')}` : null;
}

/** « T 2 · A 1 », familles à 0 retirées. */
const byFamily = (t: number, l: number) =>
  compact([t > 0 && `Transcription${NBSP}${t}`, l > 0 && `Apprentissage${NBSP}${l}`]).join(' · ');

/** Une reprise seule du jour (0 vente, montant négatif) reste affichée. */
const amount = (emoji: string, { count, amount: value }: AmountCounter, label: string, pluralForm?: string) =>
  count > 0 || value !== 0 ? `${emoji}${NBSP}${count} ${plural(count, label, pluralForm)} (${fmtEur(value)})` : '';

function cohorts({ cohorts: c }: LearningAggregate): string | null {
  return line('Cohortes isolées', [
    compact([
      c.pass_culture_signup > 0 && `Pass Culture${NBSP}${c.pass_culture_signup}`,
      c.b2b_subscription > 0 && `B2B abonnements${NBSP}${c.b2b_subscription}`,
      c.b2b_trial > 0 && `B2B essais${NBSP}${c.b2b_trial}`,
    ]).join(' · '),
  ]);
}

/** « Apprentissage : mobile 41 · web 9 », vide sans entrée. */
const learningPart = (parts: string) => (parts ? `Apprentissage : ${parts}` : '');

/** Sous « Parcours » : d'où viennent les inscrits, les usages et les abonnés. */
export function journeyDetails({ hub, transcription: t, learning: l }: Aggregate): string[] {
  return compact([
    line('Inscriptions', [topEntries(hub.signupsByLang)]),
    line('Premières utilisations', [topEntries(t.firstUsesByApp), learningPart(breakdown(l.firstUses, FIRST_USE_SURFACES))]),
    line('Nouveaux abonnements', [topEntries(t.subscriptionsByOffer), learningPart(breakdown(l.subscriptions, STORES))]),
    line('Essais convertis', [byFamily(t.trials.converted, l.trials.converted)]),
    cohorts(l),
  ]);
}

const TABLE_SIGNALS = new Set(['checkout_expired', 'dunning']);

/** Signaux hors tableau (relances panier, paiements annulés, pauses…). */
function otherSignals(family: TranscriptionAggregate | LearningAggregate): string {
  const rest = Object.fromEntries(Object.entries(family.signals).filter(([key]) => !TABLE_SIGNALS.has(key)));
  return signalsList(rest);
}

function risks({ risks: r }: LearningAggregate): string {
  return compact([
    r.failed_rebill > 0 && `échecs rebill${NBSP}${r.failed_rebill}`,
    r.on_hold > 0 && `on hold${NBSP}${r.on_hold}`,
    r.grace_expired > 0 && `grace expirée${NBSP}${r.grace_expired}`,
  ]).join(' · ');
}

/** Écart au centime près, sans bruit de virgule flottante. */
const cents = (x: number) => Math.round(x * 100);

/**
 * La colonne Hub compte aussi ce qui n'a pas de famille (carte cadeau sans
 * produit de famille, remboursement Hub) : dit ici, sinon les trois colonnes
 * du tableau semblent ne pas s'additionner.
 */
function hubOnly({ hub, transcription: t, learning: l }: Aggregate): string | null {
  const revenue = cents(hub.revenue) - cents(t.revenue) - cents(l.revenue);
  const refunds = cents(hub.refunds) - cents(t.refunds) - cents(l.refunds);
  return line('Hub hors familles', [
    revenue !== 0 ? `encaissé brut ${fmtEur(revenue / 100)}` : '',
    refunds !== 0 ? `remboursements ${fmtEur(refunds / 100)}` : '',
  ]);
}

/** Sous « Encaissements et départs » : ventes hors abonnement, part du Hub hors familles, stores, signaux, litiges. */
export function moneyDetails(agg: Aggregate): string[] {
  const { hub, transcription: t, learning: l } = agg;
  return compact([
    line('Ventes', [
      amount('🪙', hub.oneShot, "achat à l'unité", "achats à l'unité"),
      amount('🎁', hub.giftCards, 'carte cadeau', 'cartes cadeaux'),
    ]),
    hubOnly(agg),
    line('Stores', [
      amount('🔄', l.resubscribes, 'réabonnement'),
      amount('✅', l.recovered, 'récupération'),
      amount('↩️', l.refundsReversed, 'remboursement annulé', 'remboursements annulés'),
    ]),
    line('Risques stores', [risks(l)]),
    line('Intentions retirées', [byFamily(t.intentionsWithdrawn, l.intentionsWithdrawn)]),
    line('Signaux Transcription', [otherSignals(t)]),
    line('Signaux Apprentissage', [otherSignals(l)]),
    hub.disputes > 0 ? `⚖️ *${hub.disputes}* ${plural(hub.disputes, 'litige')}` : null,
  ]);
}

const UNRECOGNIZED_MAX = 10;
/** La ligne partage le bloc `context` (2 950 caractères) avec les autres contrôles : elle en garde la moitié. */
const UNRECOGNIZED_LINE_MAX = 1500;

/**
 * Non reconnus avec leur extrait, pour lire le message sans ouvrir Slack ; 10 au plus, et le tout sous
 * `UNRECOGNIZED_LINE_MAX` après échappement : les entrées en trop passent dans « … et N autres »,
 * plutôt que de faire lever `context()` et tomber le rapport du jour.
 */
function unrecognizedLine(unrecognized: readonly UnrecognizedEntry[]): string | null {
  if (!unrecognized.length) return null;
  const total = unrecognized.reduce((sum, u) => sum + u.count, 0);
  const head = `⚠️ ${total} ${plural(total, 'message non reconnu', 'messages non reconnus')} : `;
  const details = unrecognized.slice(0, UNRECOGNIZED_MAX).map((u) => `${u.bot} « ${escapeMrkdwn(u.excerpt)} » ×${u.count}`);
  const suffixOf = (rest: number) => (rest > 0 ? `, … et ${rest} autres` : '');
  let kept = details.length;
  const fits = () => (head + details.slice(0, kept).join(', ') + suffixOf(unrecognized.length - kept)).length <= UNRECOGNIZED_LINE_MAX;
  while (kept > 1 && !fits()) kept -= 1;
  return head + details.slice(0, kept).join(', ') + suffixOf(unrecognized.length - kept);
}

/** « 839,00 DKK » : devises sans taux, hors encaissé ; le montant reste dans sa devise, net des remboursements. */
function unconvertedLine(unconverted: Aggregate['unconverted']): string | null {
  const entries = Object.keys(unconverted).flatMap((code) => {
    const counter = own(unconverted, code);
    return counter ? [[code, counter] as const] : [];
  });
  if (!entries.length) return null;
  const total = entries.reduce((sum, [, { count }]) => sum + count, 0);
  const detail = entries
    .map(([code, { amount: value, refunds }]) => {
      const net = refunds ? ` (dont ${refunds} ${plural(refunds, 'remboursement déduit', 'remboursements déduits')})` : '';
      return `${fmtDecimal(value)}${NBSP}${code}${net}`;
    })
    .join(' · ');
  return `💱 ${total} ${plural(total, 'montant non converti', 'montants non convertis')}, hors encaissé (devise sans taux) : ${detail}`;
}

/** Notifications store sans compte : déjà comptées, à rattacher à la main. */
function orphansLine({ orphans }: Aggregate): string | null {
  const total = orphans.apple + orphans.google;
  if (total === 0) return null;
  const label = plural(total, 'notification store sans compte rattaché', 'notifications store sans compte rattaché');
  return `🔗 ${total} ${label} (${breakdown(orphans, ORPHAN_STORES)}), comptées dans l'apprentissage`;
}

/** Contrôles du jour : ce que le rapport n'a pas su compter ou convertir. */
export function controlLines(agg: Aggregate, dashboardUrl?: string): string[] {
  return compact([
    dashboardUrl ? `📈 <${dashboardUrl}|Tableau de bord>` : null,
    unconvertedLine(agg.unconverted),
    orphansLine(agg),
    unrecognizedLine(agg.unrecognized),
  ]);
}
