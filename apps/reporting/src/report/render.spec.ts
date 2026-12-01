import { describe, expect, it } from 'vitest';
import { aggregate, type PastDay } from './aggregate';
import { renderReport } from './render';
import { DASH, NBSP, NNBSP, fmtAverage, fmtCount, fmtEur, fmtPct, shortDay, signalsList, topEntries } from './render-format';
import type { ReportEvent } from './report-event';

const DAY = '2026-10-22';
const render = (events: ReportEvent[], history: PastDay[] = []) => renderReport(aggregate(events), { day: DAY, history });
type Rendered = ReturnType<typeof render>;

const contexts = (rendered: Rendered) =>
  rendered.blocks.filter((block) => block.type === 'context').map((block) => JSON.stringify(block));
const tables = (rendered: Rendered) => rendered.blocks.flatMap((block) => (block.type === 'table' ? [block.rows] : []));
const cells = (rendered: Rendered, label: string) =>
  tables(rendered)
    .flat()
    .find((row) => row[0].text === label)
    ?.map((cell) => cell.text);

const signup = (userId: string): ReportEvent => ({ type: 'signup', family: 'hub', lang: 'FR', userId });
const firstUse = (userId: string, family: 'transcription' | 'learning' = 'transcription'): ReportEvent => ({
  type: 'first_use',
  family,
  app: family === 'learning' ? 'PianoGo' : 'GuitarConvert',
  userId,
});
const past = (day: string, events: ReportEvent[]): PastDay => ({ day, aggregate: aggregate(events) });
/** Les cases des chiffres clés, dans l'ordre : inscrits, abonnés, solde, CA net. */
const figures = (rendered: Rendered) => {
  const grid = rendered.blocks.find((block) => block.type === 'section' && 'fields' in block);
  return grid && 'fields' in grid ? grid.fields.map((field) => field.text) : [];
};
const sectionsText = (rendered: Rendered) =>
  rendered.blocks.flatMap((block) => (block.type === 'section' && 'text' in block ? [block.text.text] : [])).join('\n');
/** Les `n` jours qui précèdent le 22/10, chacun avec les mêmes événements. */
const previousDays = (n: number, events: (i: number) => ReportEvent[]) =>
  Array.from({ length: n }, (_, i) => past(`2026-10-${String(22 - n + i).padStart(2, '0')}`, events(i)));

describe('rendu du rapport', () => {
  it('titre au jour de la semaine, deux tableaux sans cellule vide, 8 lignes au plus', () => {
    const rendered = render([]);
    expect(JSON.stringify(rendered.blocks[0])).toContain('🌟 Rapport du jeudi 22/10/2026');
    expect(tables(rendered)).toHaveLength(2);
    for (const rows of tables(rendered)) {
      expect(rows.length).toBeLessThanOrEqual(8);
      expect(rows.flat().every((cell) => cell.text.length > 0)).toBe(true);
    }
    expect(cells(rendered, 'Indicateur')).toEqual(['Indicateur', 'Transcription', 'Apprentissage', 'Hub']);
    expect(cells(rendered, 'Inscrits')).toEqual(['Inscrits', DASH, DASH, '0']);
    expect(cells(rendered, 'Abonnés / 1res utilisations')).toEqual(['Abonnés / 1res utilisations', DASH, DASH, DASH]);
  });

  it('compte les inscrits actifs le jour même en personnes, en part des inscrits', () => {
    const rendered = render([
      signup('a'), signup('b'), signup('c'), signup('d'),
      firstUse('a'), firstUse('a'), firstUse('a', 'learning'), firstUse('b', 'learning'), firstUse('z'),
    ]);
    expect(cells(rendered, 'Inscrits actifs le jour même')).toEqual([
      'Inscrits actifs le jour même',
      `1 (25,0${NBSP}%)`,
      `2 (50,0${NBSP}%)`,
      `2 (50,0${NBSP}%)`,
    ]);
  });

  it('taux du Hub : abonnés sur premières utilisations des deux familles', () => {
    const rendered = render([
      firstUse('a'), firstUse('b'), firstUse('c', 'learning'), firstUse('d', 'learning'),
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
    ]);
    expect(cells(rendered, 'Abonnés / 1res utilisations')?.slice(1)).toEqual([
      `50,00${NBSP}%`, `0,00${NBSP}%`, `25,00${NBSP}%`,
    ]);
  });

  it('compare chaque chiffre clé au même jour la semaine précédente, et trace le CA quand daily_reports les a', () => {
    const ref = past('2026-10-15', [signup('a'), signup('b'), { type: 'revenue', family: 'learning', amount: 1234.5 }]);
    const yesterday = past('2026-10-21', [{ type: 'revenue', family: 'transcription', amount: 10 }]);
    const rendered = render([signup('x')], [past('2026-10-01', []), ref, yesterday]);
    expect(figures(rendered)).toEqual([
      `*Inscrits*\n*1*  ↘ -50${NBSP}% vs jeu. 15/10`,
      '*Abonnés*\n*0*',
      '*Solde abonnés*\n*0*  (jeu. 15/10 : 0)',
      `*CA net*\n*0,00${NBSP}€*  ↘ -100${NBSP}% vs jeu. 15/10`,
    ]);
    // Moins de 7 jours consécutifs avant le rapport : pas de moyenne.
    expect(cells(rendered, 'Indicateur')).toHaveLength(4);

    const chart = rendered.blocks.find((block) => block.type === 'data_visualization');
    expect(chart).toMatchObject({
      title: 'CA par famille, 4 derniers jours (€)',
      chart: { type: 'bar', axis_config: { categories: ['01/10', '15/10', '21/10', '22/10'] } },
    });
  });

  it('moyenne des 7 jours précédents en dernière colonne, sommes rapportées pour un taux', () => {
    const subscribe: ReportEvent = { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' };
    // Du 15/10 au 21/10 : 2 inscrits par jour, un abonné un jour sur deux, 4 premières utilisations.
    const history = previousDays(7, (i) => [signup(`a${i}`), signup(`b${i}`), ...(i % 2 ? [] : [subscribe]), ...[0, 1, 2, 3].map((k) => firstUse(`f${i}${k}`))]);
    const rendered = render([signup('x')], history);
    expect(cells(rendered, 'Indicateur')?.[4]).toBe('Moy. 7 j');
    expect(cells(rendered, 'Inscrits')?.[4]).toBe('2,0');
    expect(cells(rendered, 'Abonnés')?.[4]).toBe(fmtAverage(4 / 7));
    expect(cells(rendered, 'Abonnés / 1res utilisations')?.[4]).toBe(fmtPct(4, 28));
    expect(cells(rendered, 'Solde abonnés')?.[4]).toBe('+0,6');
    expect(cells(rendered, 'Inscrits actifs le jour même')?.[4]).toBe(`0,0 (0,0${NBSP}%)`);
    // Un jour enregistré avant le compteur des actifs : « — ».
    const older = history.map(({ day, aggregate }) => {
      const { sameDayActive: _, ...rest } = aggregate;
      return { day, aggregate: rest };
    });
    expect(cells(render([], older), 'Inscrits actifs le jour même')?.[4]).toBe(DASH);
    // Un trou parmi les 7 jours : pas de moyenne.
    expect(cells(render([], history.slice(1)), 'Indicateur')).toHaveLength(4);
  });

  it('« À surveiller » : écart d’au moins 50 % sur une moyenne d’au moins 5, le plus fort d’abord', () => {
    const unsubscribe: ReportEvent = { type: 'unsubscribe', family: 'learning' };
    const history = previousDays(7, (i) => [...Array.from({ length: 10 }, (_, k) => signup(`u${i}${k}`)), unsubscribe, unsubscribe]);
    const today = [...Array.from({ length: 4 }, (_, k) => signup(`t${k}`)), ...Array.from({ length: 2 }, () => unsubscribe)];
    // Inscrits 4 contre 10 (-60 %) ; désabonnements 2 contre 2 (moyenne sous 5, ignorée de toute façon).
    expect(sectionsText(render(today, history))).toContain(`⚠️ *À surveiller* : Inscrits *4* (moy. 7${NBSP}j 10,0, -60${NBSP}%)`);
    const quiet = Array.from({ length: 9 }, (_, k) => signup(`q${k}`));
    expect(sectionsText(render(quiet, history))).not.toContain('À surveiller');
    // Sans les 7 jours précédents, rien à comparer.
    expect(sectionsText(render(today, history.slice(1)))).not.toContain('À surveiller');
  });

  it('solde abonnés : abonnés moins désabonnements, par famille et en tête', () => {
    const rendered = render([
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
      { type: 'unsubscribe', family: 'learning' },
      { type: 'unsubscribe', family: 'learning' },
      { type: 'unsubscribe', family: 'learning' },
    ]);
    expect(cells(rendered, 'Solde abonnés')?.slice(1)).toEqual(['+2', '-3', '-1']);
    expect(figures(rendered)[2]).toBe('*Solde abonnés*\n🔴 *-1*');
  });

  it('7 derniers jours face aux 7 précédents, seulement sur 14 jours consécutifs', () => {
    const day = (offset: number, signups: number) =>
      past(`2026-10-${String(22 + offset).padStart(2, '0')}`, Array.from({ length: signups }, (_, i) => signup(`u${i}`)));
    // 13 jours avant le 22/10 : du 09/10 au 21/10. 1 inscrit par jour sur les 7 premiers, 2 ensuite.
    const history = Array.from({ length: 13 }, (_, i) => day(i - 13, i < 7 ? 1 : 2));
    const today = Array.from({ length: 2 }, (_, i) => signup(`t${i}`));
    const [signups, subscriptions, balance, revenue] = figures(render(today, history));
    expect(signups).toContain(`_7${NBSP}j : 14 (+100${NBSP}%)_`);
    expect(subscriptions).toContain(`_7${NBSP}j : 0_`);
    expect(balance).toContain(`_7${NBSP}j : 0 (préc. 0)_`);
    expect(revenue).toContain(`_7${NBSP}j : 0,00${NBSP}€_`);
    // Un trou dans les 14 jours : pas de tendance.
    const holed = history.filter((p) => p.day !== '2026-10-15');
    expect(figures(render(today, holed)).join()).not.toContain(`7${NBSP}j`);
  });

  it('sans historique : ni comparaison, ni moyenne, ni graphique', () => {
    const rendered = render([]);
    expect(cells(rendered, 'Indicateur')).toHaveLength(4);
    expect(rendered.blocks.some((block) => block.type === 'data_visualization')).toBe(false);
  });

  it('dit combien de notifications store sont restées sans compte, par store', () => {
    const lines = contexts(
      render([
        { type: 'orphan', family: 'learning', store: 'apple' },
        { type: 'orphan', family: 'learning', store: 'google' },
        { type: 'orphan', family: 'learning', store: 'google' },
      ]),
    );
    expect(lines).toEqual([
      expect.stringContaining(`🔗 3 notifications store sans compte rattaché (🍏${NBSP}1 · 🤖${NBSP}2), comptées dans l'apprentissage`),
    ]);
  });

  it('au singulier pour une seule, rien sans orphelin', () => {
    expect(contexts(render([{ type: 'orphan', family: 'learning', store: 'apple' }]))).toEqual([
      expect.stringContaining(`🔗 1 notification store sans compte rattaché (🍏${NBSP}1)`),
    ]);
    expect(contexts(render([]))).toEqual([]);
  });

  it('une reprise seule du jour reste affichée, avec son CA négatif', () => {
    const rendered = render([
      { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: -20 },
      { type: 'gift_card', family: 'transcription', product: 'PianoConvert', amount: -10 },
      { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: -15 },
    ]);
    expect(cells(rendered, 'CA')?.slice(1)).toEqual([`-30,00${NBSP}€`, `-15,00${NBSP}€`, `-45,00${NBSP}€`]);
    expect(contexts(rendered).join()).toContain(`🪙${NBSP}0 achat à l'unité (-20,00${NBSP}€) | 🎁${NBSP}0 carte cadeau (-25,00${NBSP}€)`);
  });

  it('dit ce que la colonne Hub compte hors familles, rien quand elle n’est que leur somme', () => {
    const rendered = render([
      { type: 'revenue', family: 'transcription', kind: 'subscription', amount: 120 },
      { type: 'gift_card', family: 'hub', product: 'Hub', amount: 48 },
      { type: 'refund', family: 'hub', amount: 5 },
    ]);
    expect(cells(rendered, 'CA')?.slice(1)).toEqual([`120,00${NBSP}€`, `0,00${NBSP}€`, `168,00${NBSP}€`]);
    expect(contexts(rendered).join()).toContain(`*Hub hors familles* : CA 48,00${NBSP}€ | remboursements 5,00${NBSP}€`);
    const familiesOnly = render([{ type: 'revenue', family: 'transcription', kind: 'subscription', amount: 120 }]);
    expect(contexts(familiesOnly).join()).not.toContain('Hub hors familles');
  });

  it('détaille sous chaque tableau ce que les lignes ne montrent pas', () => {
    const rendered = render([
      { type: 'signup', family: 'hub', lang: 'EN' },
      { type: 'first_use', family: 'learning', app: 'PianoGo', surface: 'mobile' },
      { type: 'subscription', family: 'learning', store: 'apple' },
      { type: 'trial_conversion', family: 'learning' },
      { type: 'cohort', family: 'learning', cohort: 'b2b_trial' },
      { type: 'signal', family: 'transcription', signal: 'payment_canceled' },
      { type: 'signal', family: 'transcription', signal: 'cancel_withdrawn' },
      { type: 'signal', family: 'hub', signal: 'dispute' },
      { type: 'risk', family: 'learning', risk: 'on_hold' },
      { type: 'resubscribe', family: 'learning', amount: 9.99 },
    ]);
    const [journey, money] = contexts(rendered);
    expect(journey).toContain(`*Inscrits* : EN${NBSP}1`);
    expect(journey).toContain(`*1res utilisations* : 📱${NBSP}1`);
    expect(journey).toContain(`*Abonnés* : 🍏${NBSP}1`);
    expect(journey).toContain(`*Essais convertis* : Apprentissage${NBSP}1`);
    expect(journey).toContain(`*Cohortes isolées* : B2B essais${NBSP}1`);
    expect(money).toContain(`*Stores* : 🔄${NBSP}1 réabonnement (9,99${NBSP}€)`);
    expect(money).toContain(`*Risques stores* : on hold${NBSP}1`);
    expect(money).toContain(`*Intentions retirées* : Transcription${NBSP}1`);
    expect(money).toContain(`*Signaux Transcription* : 1${NBSP}paiement annulé`);
    expect(money).toContain('⚖️ *1* litige');
  });

  it('un remboursement non converti se déduit et se signale, même à solde nul ou négatif', () => {
    const usd = (amount: number): ReportEvent => ({ type: 'unconverted', family: 'learning', currency: 'USD', amount });
    expect(contexts(render([usd(9.99), usd(-9.99)]))).toEqual([
      expect.stringContaining(`💱 2 montants non convertis, hors CA (devise sans taux) : 0,00${NBSP}USD (dont 1 remboursement déduit)`),
    ]);
    expect(contexts(render([usd(-9.99)]))).toEqual([expect.stringContaining(`: -9,99${NBSP}USD (dont 1 remboursement déduit)`)]);
  });
});

describe('formats', () => {
  it('montants, nombres et taux à la française', () => {
    expect(fmtEur(1068.12)).toBe(`1${NNBSP}068,12${NBSP}€`);
    expect(fmtEur(-0.001)).toBe(`0,00${NBSP}€`);
    expect(fmtEur(-1234567.891)).toBe(`-1${NNBSP}234${NNBSP}567,89${NBSP}€`);
    expect(fmtCount(12345)).toBe(`12${NNBSP}345`);
    expect(fmtCount(undefined)).toBe(DASH);
    expect(fmtPct(1, 3)).toBe(`33,33${NBSP}%`);
    expect(fmtPct(1, 0)).toBe(DASH);
    expect(shortDay('2026-11-23')).toBe('lun. 23/11');
  });

  it('cinq entrées au plus, le reste résumé', () => {
    expect(topEntries({ a: 1, b: 6, c: 0, d: 3, e: 2, f: 5, g: 4 })).toBe(
      ['b', 'f', 'g', 'd', 'e'].map((k) => `${k}${NBSP}${{ b: 6, f: 5, g: 4, d: 3, e: 2 }[k]}`).join(' · ') + ` · 1${NBSP}autre${NBSP}1`,
    );
  });

  it('un signal homonyme du prototype garde sa clé', () => {
    expect(signalsList({ constructor: 2, toString: 1 })).toBe(`2${NBSP}constructor · 1${NBSP}toString`);
  });
});
