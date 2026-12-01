/**
 * Les chiffres clés en tête du rapport, une case par chiffre (Slack les range
 * sur deux colonnes) : la valeur du jour et son écart à la moyenne des 7 jours
 * précédents, la référence des tableaux et des alertes. Essai J du 2026-12-01 :
 * l'essai I comparait aussi au même jour J-7 et aux 7 jours glissants, trois
 * références pour un message ; la tendance de la semaine va à l'hebdomadaire.
 */
import type { PastAggregate } from './aggregate';
import { MEAN_LABEL, fmtChange, fmtCount, fmtEur, fmtSigned, fmtSignedAverage } from './render-format';
import { avg, net } from './render-tables';

interface Figure {
  label: string;
  of: (agg: PastAggregate) => number;
  fmt: (n: number) => string;
  /** Un solde se compare en valeur, pas en % : sa base change de signe. */
  signed?: true;
}

const FIGURES: readonly Figure[] = [
  { label: 'Inscriptions', of: ({ hub }) => hub.signups, fmt: fmtCount },
  { label: 'Nouveaux abonnements', of: ({ hub }) => hub.subscriptions, fmt: fmtCount },
  { label: 'Solde d’abonnements', of: net, fmt: fmtSigned, signed: true },
  { label: 'Encaissé net', of: ({ hub }) => hub.net, fmt: fmtEur },
];

const dot = (n: number) => (n > 0 ? '🟢 ' : n < 0 ? '🔴 ' : '');

/** « ↘ -10 % vs moy. 7 j », ou « (moy. 7 j : +0,4) » pour un solde. */
function versusMean(figure: Figure, value: number, previous: readonly PastAggregate[]): string | null {
  if (!previous.length) return null;
  const mean = avg(previous, figure.of);
  if (figure.signed) return `(${MEAN_LABEL} : ${fmtSignedAverage(mean)})`;
  const change = fmtChange(value, mean);
  return change ? `${change} vs ${MEAN_LABEL}` : null;
}

function cell(figure: Figure, agg: PastAggregate, previous: readonly PastAggregate[]): string {
  const value = figure.of(agg);
  const head = `${figure.signed ? dot(value) : ''}*${figure.fmt(value)}*`;
  const versus = versusMean(figure, value, previous);
  return `*${figure.label}*\n${versus ? `${head}  ${versus}` : head}`;
}

/** Les quatre cases ; `previous` : les 7 jours qui précèdent le rapport, ou vide s'il en manque un. */
export const headline = (agg: PastAggregate, previous: readonly PastAggregate[]): string[] =>
  FIGURES.map((figure) => cell(figure, agg, previous));
