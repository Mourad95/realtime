/**
 * Le rapport du matin en Block Kit : Hub, Transcription, Apprentissage,
 * Résumé. Portage de `slack-report/render.gs`, vérifié par `golden.spec.ts` :
 * même texte au caractère près, que l'équipe lit chaque matin, hors l'écart
 * voulu du Résumé (« → CA net » les jours de remboursement).
 */
import type { Aggregate, AmountCounter, HubAggregate, LearningAggregate, TranscriptionAggregate, UnrecognizedEntry } from './aggregate';
import {
  type Block,
  NBSP,
  breakdown,
  compact,
  context,
  divider,
  entriesList,
  escapeMrkdwn,
  fmtAmount,
  fmtRate,
  giftCardsLine,
  header,
  intentionsLine,
  metricLine,
  plural,
  section,
  signalsList,
  trialsLine,
  unsubscribesLine,
  withDetail,
} from './render-format';

export interface RenderOptions {
  /** « 18/09/2026 ». */
  dateLabel: string;
  dashboardUrl?: string;
}

const rateLine = (rate: number | null) => `📊${NBSP}Taux${NBSP}${fmtRate(rate)}`;
const revenueLine = (revenue: number) => (revenue > 0 ? `💶${NBSP}CA${NBSP}${fmtAmount(revenue)}` : null);
const refundsLine = (refunds: number) =>
  refunds > 0 ? `💸${NBSP}remboursements${NBSP}${fmtAmount(refunds)}` : null;
const amountLine = (emoji: string, { count, amount }: AmountCounter, label: string, pluralForm?: string) =>
  count > 0 || amount !== 0 ? withDetail(metricLine(emoji, count, label, pluralForm), fmtAmount(amount)) : null;

function renderHub(hub: HubAggregate): Block[] {
  const lines = compact([
    hub.signups > 0 ? withDetail(metricLine('😄', hub.signups, 'inscrit'), entriesList(hub.signupsByLang)) : null,
    hub.subscriptions > 0 ? metricLine('🎉', hub.subscriptions, 'abonné') : null,
    rateLine(hub.rate),
    revenueLine(hub.revenue),
    // Le CA net n'apporte rien sans remboursement : il ne s'affiche qu'avec eux.
    hub.refunds > 0
      ? `💸${NBSP}remboursements${NBSP}${fmtAmount(hub.refunds)} → CA${NBSP}net${NBSP}${fmtAmount(hub.net)}`
      : null,
    amountLine('🪙', hub.oneShot, "achat à l'unité", "achats à l'unité"),
    amountLine('🎁', hub.giftCards, 'carte cadeau', 'cartes cadeaux'),
    hub.disputes > 0 ? metricLine('⚖️', hub.disputes, 'litige') : null,
  ]);
  return [header('🏠 Hub'), section(lines.join('\n'))];
}

function renderTranscription(t: TranscriptionAggregate): Block[] {
  const signals = signalsList(t.signals);
  const lines = compact([
    t.firstUses > 0
      ? withDetail(
          metricLine('🎵', t.firstUses, 'première utilisation', 'premières utilisations'),
          entriesList(t.firstUsesByApp),
        )
      : null,
    // Toujours affichée, même à 0 : le taux qui suit se lit avec son numérateur.
    withDetail(metricLine('🎉', t.subscriptions, 'abonné'), entriesList(t.subscriptionsByOffer)),
    rateLine(t.rate),
    revenueLine(t.revenue),
    refundsLine(t.refunds),
    giftCardsLine(t.giftCards),
    intentionsLine(t.intentions, t.intentionsWithdrawn),
    unsubscribesLine(t.unsubscribes),
    trialsLine(t.trials),
    signals ? `🔔${NBSP}signaux${NBSP}:${NBSP}${signals}` : null,
  ]);
  return [header('🎼 Transcription'), section(lines.join('\n'))];
}

const FIRST_USE_EMOJIS = { mobile: '📱', web: '💻', unknown: '❔' } as const;
const SUBSCRIPTION_EMOJIS = { web: '💻', apple: '🍏', google: '🤖' } as const;

function learningRisksLine({ risks }: LearningAggregate): string | null {
  const parts = compact([
    risks.failed_rebill > 0 ? `échecs rebill${NBSP}${risks.failed_rebill}` : null,
    risks.on_hold > 0 ? `on hold${NBSP}${risks.on_hold}` : null,
    risks.grace_expired > 0 ? `grace expirée${NBSP}${risks.grace_expired}` : null,
  ]);
  if (!parts.length) return null;
  const total = risks.failed_rebill + risks.on_hold + risks.grace_expired;
  return `⚠️${NBSP}*${total}* ${plural(total, 'risque')} (${parts.join(' · ')})`;
}

function learningLines(l: LearningAggregate): string[] {
  return compact([
    l.firstUses.total > 0
      ? withDetail(
          metricLine('🎓', l.firstUses.total, 'première utilisation', 'premières utilisations'),
          breakdown(l.firstUses, FIRST_USE_EMOJIS),
        )
      : null,
    withDetail(metricLine('🎉', l.subscriptions.total, 'abonné'), breakdown(l.subscriptions, SUBSCRIPTION_EMOJIS)),
    rateLine(l.rate),
    trialsLine(l.trials),
    amountLine('🔄', l.resubscribes, 'réabonnement'),
    amountLine('✅', l.recovered, 'récupération'),
    giftCardsLine(l.giftCards),
    revenueLine(l.revenue),
    refundsLine(l.refunds),
    amountLine('↩️', l.refundsReversed, 'remboursement annulé'),
    intentionsLine(l.intentions, l.intentionsWithdrawn),
    unsubscribesLine(l.unsubscribes),
    learningRisksLine(l),
  ]);
}

function cohortsContext({ cohorts }: LearningAggregate): Block | null {
  const parts = compact([
    cohorts.pass_culture_signup > 0 ? `Pass Culture${NBSP}${cohorts.pass_culture_signup}` : null,
    cohorts.b2b_subscription > 0 ? `B2B abonnements${NBSP}${cohorts.b2b_subscription}` : null,
    cohorts.b2b_trial > 0 ? `B2B essais${NBSP}${cohorts.b2b_trial}` : null,
  ]);
  return parts.length ? context(`🏷️ Cohortes isolées : ${parts.join(' · ')}`) : null;
}

function renderLearning(l: LearningAggregate): Block[] {
  const cohorts = cohortsContext(l);
  return [header('🎓 Apprentissage'), section(learningLines(l).join('\n')), ...(cohorts ? [cohorts] : [])];
}

const UNRECOGNIZED_MAX = 10;

/** Non reconnus avec leur extrait, pour lire le message sans ouvrir Slack ; 10 au plus. */
function unrecognizedLine(unrecognized: readonly UnrecognizedEntry[]): string | null {
  if (!unrecognized.length) return null;
  const total = unrecognized.reduce((sum, u) => sum + u.count, 0);
  const shown = unrecognized.slice(0, UNRECOGNIZED_MAX);
  const rest = unrecognized.length - shown.length;
  const detail = shown.map((u) => `${u.bot} « ${escapeMrkdwn(u.excerpt)} » ×${u.count}`).join(', ');
  const suffix = rest > 0 ? `, … et ${rest} autres` : '';
  return `⚠️ ${total} ${plural(total, 'message non reconnu', 'messages non reconnus')} : ${detail}${suffix}`;
}

/** « 839,00 DKK » : devises sans taux, hors CA ; le montant reste dans sa devise, net des remboursements. */
function unconvertedLine(unconverted: Aggregate['unconverted']): string | null {
  const codes = Object.keys(unconverted);
  if (!codes.length) return null;
  const total = codes.reduce((sum, code) => sum + unconverted[code].count, 0);
  const detail = codes
    .map((code) => {
      const { amount, refunds } = unconverted[code];
      const net = refunds ? ` (dont ${refunds} ${plural(refunds, 'remboursement déduit', 'remboursements déduits')})` : '';
      return `${amount.toFixed(2).replace('.', ',')}${NBSP}${code}${net}`;
    })
    .join(' · ');
  return `💱 ${total} ${plural(total, 'montant non converti', 'montants non convertis')}, hors CA (devise sans taux) : ${detail}`;
}

const ORPHAN_EMOJIS = { apple: '🍏', google: '🤖' } as const;

/** Notifications store sans compte : déjà comptées, à rattacher à la main. */
function orphansLine({ orphans }: Aggregate): string | null {
  const total = orphans.apple + orphans.google;
  if (total === 0) return null;
  const label = plural(total, 'notification store sans compte rattaché', 'notifications store sans compte rattaché');
  return `🔗 ${withDetail(`${total} ${label}`, breakdown(orphans, ORPHAN_EMOJIS))}, comptées dans l'apprentissage`;
}

function renderSummary(agg: Aggregate, { dashboardUrl }: RenderOptions): Block[] {
  const rates = [
    `Hub${NBSP}${fmtRate(agg.hub.rate)}`,
    `Transcription${NBSP}${fmtRate(agg.transcription.rate)}`,
    `Apprentissage${NBSP}${fmtRate(agg.learning.rate)}`,
  ];
  const total = `💶${NBSP}CA total${NBSP}${fmtAmount(agg.hub.revenue)}`;
  const revenue = agg.hub.refunds > 0 ? `${total} → CA${NBSP}net${NBSP}${fmtAmount(agg.hub.net)}` : total;
  const lines = [`📊${NBSP}${rates.join(' · ')}`, revenue];
  const contexts = compact([
    dashboardUrl ? `📈 <${dashboardUrl}|Tableau de bord>` : null,
    unconvertedLine(agg.unconverted),
    orphansLine(agg),
    unrecognizedLine(agg.unrecognized),
  ]);
  return [header('📊 Résumé'), section(lines.join('\n')), ...contexts.map(context)];
}

export function renderReport(agg: Aggregate, options: RenderOptions): { blocks: Block[] } {
  return {
    blocks: [
      header(`🌟 Rapport du ${options.dateLabel}`),
      ...renderHub(agg.hub),
      divider(),
      ...renderTranscription(agg.transcription),
      divider(),
      ...renderLearning(agg.learning),
      divider(),
      ...renderSummary(agg, options),
    ],
  };
}
