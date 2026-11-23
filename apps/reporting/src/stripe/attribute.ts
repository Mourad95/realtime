/**
 * Les lignes Stripe du jour → événements du rapport. Pur.
 *
 * Famille d'une ligne :
 *  - carte GiftUp : compte legacy → apprentissage (ses cartes sont celles de
 *    PianoGo, hub/api `services/reporting/revenueMetricsV2.ts` § achat hors
 *    facture) ; compte HUB → d'après l'offre nommée dans le titre
 *    (`giftCardFamily`), au Hub seul si le titre est illisible ;
 *  - compte legacy : tout entier d'apprentissage (hub/api
 *    `services/facts/stripeBillingFacts.ts` § `familyOf`) ;
 *  - compte HUB : celle du fait `payment.succeeded` de la vente, retrouvé par
 *    `orderReference` (`references`, résolu par `stripe-day.ts`).
 * Une ligne HUB sans fait n'est pas devinée : elle ressort en « non rattachée »
 * et part en alerte.
 */
import { unrecognized, type Family, type ReportEvent } from '../report/report-event';
import { type BalanceLine, UNREADABLE_GIFT_CARD } from './balance-line';

export interface SaleFact {
  family: 'learning' | 'transcription';
  kind: string;
}

export interface StripeDay {
  events: ReportEvent[];
  /** Lignes HUB sans fait : comptées nulle part, à signaler. */
  unattributed: BalanceLine[];
}

/**
 * Une carte de transcription nomme son offre (SOLO, GALAXY, UNIVERSE), jamais traduite ; toute autre
 * carte est PianoGo. Le titre Stripe est celui de l'article Gift Up (« Carta Pianista - 3 mesi ») :
 * la règle rend son groupe Gift Up (« XX - PianoGo » ou « XX ») pour les 42 articles du compte
 * Galaxy (relevé `GET /items` du 2026-11-23). Majuscules exigées : « solo » est un mot courant.
 */
export function giftCardFamily(title: string): 'learning' | 'transcription' {
  return /\b(SOLO|GALAXY|UNIVERSE)\b/.test(title) ? 'transcription' : 'learning';
}

type Attribution = { family: Family; kind?: string };

function attributionOf(line: BalanceLine, references: ReadonlyMap<string, SaleFact>): Attribution | null {
  if (line.giftCard !== undefined) {
    if (line.account === 'legacy') return { family: 'learning' };
    // Titre illisible : l'offre ne se lit pas, la carte reste au Hub seul plutôt qu'en apprentissage.
    return { family: line.giftCard === UNREADABLE_GIFT_CARD ? 'hub' : giftCardFamily(line.giftCard) };
  }
  if (line.account === 'legacy') return { family: 'learning' };
  return (line.orderReference && references.get(line.orderReference)) || null;
}

function eventOf(line: BalanceLine, { family, kind }: Attribution): ReportEvent {
  const { amount } = line;
  // Le solde Stripe est en euros (relevé du 19/10). Une ligne restée dans une autre devise (PayPal
  // sans taux Stripe, `balance-line.ts`) n'est pas convertie ici : aucun taux ne s'invente.
  if (line.currency !== 'eur') {
    // Un remboursement se déduit des ventes de sa devise, comme du CA.
    const signed = line.side === 'refund' ? -amount : amount;
    return { type: 'unconverted', family, currency: line.currency.toUpperCase(), amount: signed };
  }
  if (line.side === 'refund') return { type: 'refund', family, amount };
  if (line.giftCard !== undefined) return { type: 'gift_card', family, product: line.giftCard, amount };
  return kind ? { type: 'revenue', family, amount, kind } : { type: 'revenue', family, amount };
}

const unattributedExcerpt = (line: BalanceLine) =>
  `${line.side === 'refund' ? 'remboursement' : 'paiement'} ${line.account.toUpperCase()} non rattaché`;

export function attributeLines(lines: readonly BalanceLine[], references: ReadonlyMap<string, SaleFact>): StripeDay {
  const day: StripeDay = { events: [], unattributed: [] };
  for (const line of lines) {
    const attribution = attributionOf(line, references);
    if (attribution) {
      day.events.push(eventOf(line, attribution));
    } else {
      day.unattributed.push(line);
      day.events.push(unrecognized('stripe', unattributedExcerpt(line)));
    }
  }
  return day;
}
