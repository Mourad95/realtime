/**
 * Les chiffres clés en tête du rapport, une case par chiffre (Slack les range
 * sur deux colonnes) : la valeur du jour et son écart à la moyenne des 7 jours
 * précédents, la référence des tableaux et des alertes. Essai J du 2026-12-01 :
 * l'essai I comparait aussi au même jour J-7 et aux 7 jours glissants, trois
 * références pour un message ; la tendance de la semaine va à l'hebdomadaire.
 */
import type { PastAggregate } from './aggregate';
import { MEAN_LABEL, fmtChange, fmtSigned, fmtSignedAverage } from './render-format';
import { MIN_MEAN, avg, fmtMean, fmtValue, net, type Kind } from './render-tables';

interface Figure {
  label: string;
  of: (agg: PastAggregate) => number;
  /** `signed` : un solde, comparé en valeur, pas en % : sa base change de signe. */
  kind: Kind | 'signed';
}

const FIGURES: readonly Figure[] = [
  { label: 'Inscriptions', of: ({ hub }) => hub.signups, kind: 'count' },
  { label: 'Nouveaux abonnements', of: ({ hub }) => hub.subscriptions, kind: 'count' },
  { label: 'Solde d’abonnements', of: net, kind: 'signed' },
  { label: 'Encaissé net', of: ({ hub }) => hub.net, kind: 'eur' },
];

const fmtFigure = ({ kind }: Figure, n: number) => (kind === 'signed' ? fmtSigned(n) : fmtValue(kind, n));
const fmtFigureMean = ({ kind }: Figure, n: number) => (kind === 'signed' ? fmtSignedAverage(n) : fmtMean(kind, n));

const dot = (n: number) => (n > 0 ? '🟢 ' : n < 0 ? '🔴 ' : '');

/** « ↘ -10 % vs moy. 7 j » ; « (moy. 7 j : +0,4) » pour un solde ou sous `MIN_MEAN`. */
function versusMean(figure: Figure, value: number, previous: readonly PastAggregate[]): string | null {
  if (!previous.length) return null;
  const mean = avg(previous, figure.of);
  const change = figure.kind !== 'signed' && mean >= MIN_MEAN ? fmtChange(value, mean) : null;
  return change ? `${change} vs ${MEAN_LABEL}` : `(${MEAN_LABEL} : ${fmtFigureMean(figure, mean)})`;
}

function cell(figure: Figure, agg: PastAggregate, previous: readonly PastAggregate[]): string {
  const value = figure.of(agg);
  const head = `${figure.kind === 'signed' ? dot(value) : ''}*${fmtFigure(figure, value)}*`;
  const versus = versusMean(figure, value, previous);
  return `*${figure.label}*\n${versus ? `${head}  ${versus}` : head}`;
}

/** Les quatre cases ; `previous` : les 7 jours qui précèdent le rapport, ou vide s'il en manque un. */
export const headline = (agg: PastAggregate, previous: readonly PastAggregate[]): string[] =>
  FIGURES.map((figure) => cell(figure, agg, previous));
