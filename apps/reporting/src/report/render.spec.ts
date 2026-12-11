import { describe, expect, it } from 'vitest';
import { aggregate, type PastDay } from './aggregate';
import { renderReport } from './render';
import { DASH, NBSP, NNBSP, collapsed, context, fmtAverage, fmtCount, fmtEur, fmtPct, fmtPer100, header, signalsList, topEntries } from './render-format';
import { unrecognized, type ReportEvent } from './report-event';

const DAY = '2026-10-22';
const render = (events: ReportEvent[], history: PastDay[] = []) => renderReport(aggregate(events), { day: DAY, history });
type Rendered = ReturnType<typeof render>;

/** Les blocs, ceux des sections repliées compris. */
const flat = (rendered: Rendered) => rendered.blocks.flatMap((block) => (block.type === 'container' ? block.child_blocks : [block]));
const contexts = (rendered: Rendered) =>
  flat(rendered).filter((block) => block.type === 'context').map((block) => JSON.stringify(block));
const tables = (rendered: Rendered) => flat(rendered).flatMap((block) => (block.type === 'table' ? [block.rows] : []));
const cells = (rendered: Rendered, label: string) =>
  tables(rendered)
    .flat()
    .find((row) => row[0].text === label)
    ?.map((cell) => cell.text);
/** Transcription, Apprentissage, Hub d'une ligne, quelle que soit la place des colonnes. */
const families = (row: string[] | undefined) => row && [row.at(-2), row.at(-1), row[1]];

const signup = (userId: string): ReportEvent => ({ type: 'signup', family: 'hub', lang: 'FR', userId });
const firstUse = (userId: string, family: 'transcription' | 'learning' = 'transcription'): ReportEvent => ({
  type: 'first_use',
  family,
  app: family === 'learning' ? 'PianoGo' : 'GuitarConvert',
  userId,
});
const past = (day: string, events: ReportEvent[]): PastDay => ({ day, aggregate: aggregate(events) });
/** Les cases des chiffres clés, dans l'ordre : inscrits, abonnés, solde, encaissé net. */
const figures = (rendered: Rendered) => {
  const grid = rendered.blocks.find((block) => block.type === 'section' && 'fields' in block);
  return grid && 'fields' in grid ? grid.fields.map((field) => field.text) : [];
};
/** Les lignes d'« À surveiller », sans le titre. */
const alertItems = (rendered: Rendered) => {
  const text = rendered.blocks.flatMap((block) => (block.type === 'section' && 'text' in block ? [block.text.text] : [])).find((t) => t.startsWith('⚠️'));
  return text ? text.split('\n').slice(1) : [];
};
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
    expect(cells(rendered, 'Indicateur')).toEqual(['Indicateur', 'Hub', 'Transcr.', 'Appr.']);
    expect(cells(rendered, 'Inscriptions')).toEqual(['Inscriptions', '0', DASH, DASH]);
    expect(cells(rendered, 'Abonnements / 100 premières utilisations')).toEqual(['Abonnements / 100 premières utilisations', DASH, DASH, DASH]);
  });

  it('tableaux repliés sous un résumé abrégé de ce que la grille ne montre pas, au singulier pour un', () => {
    const signal = (signal: string): ReportEvent => ({ type: 'signal', family: 'transcription', signal });
    const rendered = render([
      signup('a'), signup('b'), firstUse('a'), firstUse('c', 'learning'),
      signal('checkout_expired'), signal('dunning'), signal('dunning'),
      { type: 'revenue', family: 'transcription', kind: 'subscription', amount: 1068.12 },
      { type: 'signal', family: 'learning', signal: 'cancel_scheduled' },
    ]);
    const sections = rendered.blocks.filter((block) => block.type === 'container');
    expect(sections).toMatchObject([
      {
        title: { text: 'Parcours' },
        subtitle: { text: `J0${NBSP}50,0${NBSP}% · 2${NBSP}1res utilisations` },
        is_collapsible: true,
        default_collapsed: true,
        width: 'full',
      },
      {
        title: { text: 'Encaissements et départs' },
        subtitle: { text: `2${NBSP}impayés · 1${NBSP}intent. de résil.` },
      },
    ]);
    expect(sections.map((block) => block.type === 'container' && block.child_blocks[0].type)).toEqual(['table', 'table']);
  });

  it('sous-titre du parcours sans deux chiffres collés à 0 ou 1 première utilisation (fil 30354)', () => {
    const parcours = (events: ReportEvent[]) =>
      render(events).blocks.find((block) => block.type === 'container' && block.title.text === 'Parcours');
    expect(parcours([])).toMatchObject({ subtitle: { text: `J0${NBSP}${DASH} · aucune${NBSP}1re utilisation` } });
    expect(parcours([signup('a'), firstUse('a')])).toMatchObject({ subtitle: { text: `J0${NBSP}100,0${NBSP}% · une${NBSP}1re utilisation` } });
  });

  it('activation J0 : inscrits qui utilisent une app le jour même, en personnes, en part des inscriptions', () => {
    const rendered = render([
      signup('a'), signup('b'), signup('c'), signup('d'),
      firstUse('a'), firstUse('a'), firstUse('a', 'learning'), firstUse('b', 'learning'), firstUse('z'),
    ]);
    expect(cells(rendered, 'Activation J0')).toEqual([
      'Activation J0',
      `2 (50,0${NBSP}%)`,
      `1 (25,0${NBSP}%)`,
      `2 (50,0${NBSP}%)`,
    ]);
  });

  it('abonnements pour 100 premières utilisations, Hub compris, sans « % » de taux de conversion', () => {
    const rendered = render([
      firstUse('a'), firstUse('b'), firstUse('c', 'learning'), firstUse('d', 'learning'),
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
    ]);
    expect(families(cells(rendered, 'Abonnements / 100 premières utilisations'))).toEqual(['50,00', '0,00', '25,00']);
  });

  it('compare chaque chiffre clé à la moyenne des 7 jours précédents, en % au-dessus du plancher', () => {
    const unsubscribe: ReportEvent = { type: 'unsubscribe', family: 'learning' };
    const subscribe: ReportEvent = { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' };
    const signups = (prefix: string, n: number) => Array.from({ length: n }, (_, k) => signup(`${prefix}${k}`));
    const history = previousDays(7, (i) => [
      ...signups(`a${i}-`, 10),
      ...(i < 3 ? [unsubscribe] : []),
      ...(i === 0 ? [subscribe] : []),
      { type: 'revenue', family: 'learning', amount: 70 },
    ]);
    const rendered = render([...signups('x', 15), subscribe, subscribe, subscribe], history);
    const mean = `moy.${NBSP}7${NBSP}j`;
    expect(figures(rendered)).toEqual([
      `*Inscriptions*\n*15*  ↗ +50${NBSP}% vs ${mean}`,
      // 3 contre 1 en 7 jours : une moyenne de 0,1 sous le plancher, pas « +2000 % ».
      `*Nouveaux abonnements*\n*3*  (${mean} : 0,1)`,
      `*Solde d’abonnements*\n🟢 *+3*  (${mean} : -0,3)`,
      `*Encaissé net*\n*0,00${NBSP}€*  ↘ -100${NBSP}% vs ${mean}`,
    ]);
    // Un trou parmi les 7 jours : la valeur seule, et le message dit pourquoi.
    const gap = render([signup('x')], history.slice(1));
    expect(figures(gap)[0]).toBe('*Inscriptions*\n*1*');
    expect(contexts(gap)[0]).toContain(`Moyenne 7${NBSP}j indisponible : aucun rapport enregistré pour le 15/10.`);
  });

  it('trace l’encaissé des jours que daily_reports a, sans moyenne sous 7 jours consécutifs', () => {
    const rendered = render([], [past('2026-10-01', []), past('2026-10-15', []), past('2026-10-21', [])]);
    expect(cells(rendered, 'Indicateur')).toHaveLength(4);

    const chart = rendered.blocks.find((block) => block.type === 'data_visualization');
    expect(chart).toMatchObject({
      title: 'Encaissé brut par famille, 4 derniers jours (€)',
      chart: { type: 'bar', axis_config: { categories: ['01/10', '15/10', '21/10', '22/10'] } },
    });
  });

  it('moyenne des 7 jours précédents en dernière colonne, sommes rapportées pour un taux', () => {
    const subscribe: ReportEvent = { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' };
    // Du 15/10 au 21/10 : 2 inscrits par jour, un abonné un jour sur deux, 4 premières utilisations.
    const history = previousDays(7, (i) => [signup(`a${i}`), signup(`b${i}`), ...(i % 2 ? [] : [subscribe]), ...[0, 1, 2, 3].map((k) => firstUse(`f${i}${k}`))]);
    const rendered = render([signup('x')], history);
    expect(cells(rendered, 'Indicateur')).toEqual(['Indicateur', 'Hub', 'Moy. 7 j', 'Transcr.', 'Appr.']);
    expect(cells(rendered, 'Inscriptions')?.[2]).toBe('2,0');
    expect(cells(rendered, 'Nouveaux abonnements')?.[2]).toBe(fmtAverage(4 / 7));
    expect(cells(rendered, 'Abonnements / 100 premières utilisations')?.[2]).toBe(fmtPer100(4, 28));
    expect(cells(rendered, 'Solde d’abonnements')?.[2]).toBe('+0,6');
    expect(cells(rendered, 'Activation J0')?.[2]).toBe(`0,0 (0,0${NBSP}%)`);
    // Un jour enregistré avant le compteur des actifs : « — ».
    const older = history.map(({ day, aggregate }) => {
      const { sameDayActive: _, ...rest } = aggregate;
      return { day, aggregate: rest };
    });
    expect(cells(render([], older), 'Activation J0')?.[2]).toBe(DASH);
    // Un trou parmi les 7 jours : pas de moyenne.
    expect(cells(render([], history.slice(1)), 'Indicateur')).toHaveLength(4);
  });

  it('« À surveiller » : écart défavorable d’au moins 50 % sur une moyenne d’au moins 5, valeur et moyenne', () => {
    const unsubscribe: ReportEvent = { type: 'unsubscribe', family: 'learning' };
    const many = (n: number, event: (k: number) => ReportEvent) => Array.from({ length: n }, (_, k) => event(k));
    const history = previousDays(7, (i) => [...many(10, (k) => signup(`u${i}${k}`)), ...many(6, () => unsubscribe)]);
    // Inscrits 4 contre 10 (-60 %), désabonnements 12 contre 6 (+100 %) : les deux vont mal.
    const today = [...many(4, (k) => signup(`t${k}`)), ...many(12, () => unsubscribe)];
    expect(alertItems(render(today, history))).toEqual([
      `🔴 Désabonnements : *12* contre 6,0 en moyenne (+100${NBSP}%)`,
      `🔴 Inscriptions : *4* contre 10,0 en moyenne (-60${NBSP}%)`,
    ]);
    // Dans le bon sens (inscrits +100 %, désabonnements -100 %) : rien.
    expect(alertItems(render(many(20, (k) => signup(`g${k}`)), history))).toEqual([]);
    // Sans les 7 jours précédents, rien à comparer.
    expect(alertItems(render(today, history.slice(1)))).toEqual([]);
  });

  it('« À surveiller » : remboursements à partir de deux, avec leur nombre ; le brut surveillé, pas le net', () => {
    const refund = (amount: number): ReportEvent => ({ type: 'refund', family: 'transcription', amount });
    const sale = (amount: number): ReportEvent => ({ type: 'revenue', family: 'transcription', kind: 'subscription', amount });
    const history = previousDays(7, () => [sale(100), refund(10)]);
    // Un seul remboursement, même cinq fois la moyenne : un geste du SAV, pas d'alerte.
    expect(alertItems(render([sale(100), refund(49)], history))).toEqual([]);
    // Deux remboursements : l'alerte, avec leur nombre ; l'encaissé net (40 contre 90) n'en ajoute pas une seconde.
    expect(alertItems(render([sale(100), refund(30), refund(30)], history))).toEqual([
      `🔴 Remboursements : *60,00${NBSP}€ (2)* contre 10,00${NBSP}€ en moyenne (+500${NBSP}%)`,
    ]);
    // Ventes en baisse sans remboursement : l'encaissé brut alerte.
    expect(alertItems(render([sale(40)], history))).toEqual([`🔴 Encaissé brut : *40,00${NBSP}€* contre 100,00${NBSP}€ en moyenne (-60${NBSP}%)`]);
  });

  it('« À surveiller » : trois alertes au plus, le reste compté', () => {
    const many = (n: number, event: (k: number) => ReportEvent) => Array.from({ length: n }, (_, k) => event(k));
    const signal = (signal: string): ReportEvent => ({ type: 'signal', family: 'transcription', signal });
    const intention = signal('cancel_scheduled');
    const daily = (): ReportEvent[] => [...many(5, () => signal('dunning')), ...many(5, () => signal('checkout_expired')), ...many(5, () => intention), ...many(5, () => ({ type: 'unsubscribe', family: 'learning' }))];
    const history = previousDays(7, daily);
    const items = alertItems(render([...daily(), ...daily()], history));
    expect(items).toHaveLength(4);
    expect(items[3]).toBe(`_et 1${NBSP}autre, dans les tableaux à déplier ci-dessous_`);
  });

  it('solde d’abonnements : nouveaux abonnements moins désabonnements, par famille et en tête', () => {
    const rendered = render([
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
      { type: 'subscription', family: 'transcription', store: 'web', offer: 'SOLO' },
      { type: 'unsubscribe', family: 'learning' },
      { type: 'unsubscribe', family: 'learning' },
      { type: 'unsubscribe', family: 'learning' },
    ]);
    expect(families(cells(rendered, 'Solde d’abonnements'))).toEqual(['+2', '-3', '-1']);
    expect(figures(rendered)[2]).toBe('*Solde d’abonnements*\n🔴 *-1*');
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
      expect.stringContaining(`🔗 3 notifications store sans compte rattaché (iOS${NBSP}1 · Android${NBSP}2), comptées dans l'apprentissage`),
    ]);
  });

  it('au singulier pour une seule, rien sans orphelin', () => {
    expect(contexts(render([{ type: 'orphan', family: 'learning', store: 'apple' }]))).toEqual([
      expect.stringContaining(`🔗 1 notification store sans compte rattaché (iOS${NBSP}1)`),
    ]);
    expect(contexts(render([]))).toEqual([]);
  });

  it('une reprise seule du jour reste affichée, avec son encaissé négatif', () => {
    const rendered = render([
      { type: 'revenue', family: 'transcription', kind: 'one_shot', amount: -20 },
      { type: 'gift_card', family: 'transcription', product: 'PianoConvert', amount: -10 },
      { type: 'gift_card', family: 'learning', product: 'PianoGo', amount: -15 },
    ]);
    expect(families(cells(rendered, 'Encaissé brut'))).toEqual([`-30,00${NBSP}€`, `-15,00${NBSP}€`, `-45,00${NBSP}€`]);
    expect(contexts(rendered).join()).toContain(`🪙${NBSP}0 achat à l'unité (-20,00${NBSP}€) | 🎁${NBSP}0 carte cadeau (-25,00${NBSP}€)`);
  });

  it('dit ce que la colonne Hub compte hors familles, rien quand elle n’est que leur somme', () => {
    const rendered = render([
      { type: 'revenue', family: 'transcription', kind: 'subscription', amount: 120 },
      { type: 'gift_card', family: 'hub', product: 'Hub', amount: 48 },
      { type: 'refund', family: 'hub', amount: 5 },
    ]);
    expect(families(cells(rendered, 'Encaissé brut'))).toEqual([`120,00${NBSP}€`, `0,00${NBSP}€`, `168,00${NBSP}€`]);
    expect(contexts(rendered).join()).toContain(`*Hub hors familles* : encaissé brut 48,00${NBSP}€ | remboursements 5,00${NBSP}€`);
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
    expect(journey).toContain(`*Inscriptions* : EN${NBSP}1`);
    expect(journey).toContain(`*Premières utilisations* : Apprentissage : mobile${NBSP}1`);
    expect(journey).toContain(`*Nouveaux abonnements* : Apprentissage : iOS${NBSP}1`);
    expect(journey).toContain(`*Essais convertis* : Apprentissage${NBSP}1`);
    expect(journey).toContain(`*Cohortes isolées* : B2B essais${NBSP}1`);
    expect(money).toContain(`*Stores* : 🔄${NBSP}1 réabonnement (9,99${NBSP}€)`);
    expect(money).toContain(`*Risques stores* : on hold${NBSP}1`);
    expect(money).toContain(`*Intentions retirées* : Transcription${NBSP}1`);
    expect(money).toContain(`*Signaux Transcription* : 1${NBSP}paiement annulé`);
    expect(money).toContain('⚖️ *1* litige');
  });

  it('remboursements : montant et nombre, un échec de remboursement déduit sans compter', () => {
    const refund = (family: 'transcription' | 'learning' | 'hub', amount: number): ReportEvent => ({ type: 'refund', family, amount });
    const rendered = render([refund('transcription', 48), refund('learning', 50), refund('learning', 35.81), refund('hub', 5), refund('learning', -10)]);
    expect(families(cells(rendered, 'Remboursements (€ / nb)'))).toEqual([
      `48,00${NBSP}€ (1)`,
      `75,81${NBSP}€ (2)`,
      `128,81${NBSP}€ (4)`,
    ]);
  });

  it('un remboursement non converti se déduit et se signale, même à solde nul ou négatif', () => {
    const usd = (amount: number): ReportEvent => ({ type: 'unconverted', family: 'learning', currency: 'USD', amount });
    expect(contexts(render([usd(9.99), usd(-9.99)]))).toEqual([
      expect.stringContaining(`💱 2 montants non convertis, hors encaissé (devise sans taux) : 0,00${NBSP}USD (dont 1 remboursement déduit)`),
    ]);
    expect(contexts(render([usd(-9.99)]))).toEqual([expect.stringContaining(`: -9,99${NBSP}USD (dont 1 remboursement déduit)`)]);
  });
});

describe('formats', () => {
  it('section repliée : lève au-delà des limites de Slack plutôt que de couper en silence', () => {
    const blocks = (n: number) => Array.from({ length: n }, () => context('x'));
    expect(collapsed('Parcours', 'résumé', blocks(10))).toMatchObject({ type: 'container', child_blocks: blocks(10) });
    expect(() => collapsed('Parcours', 'résumé', blocks(11))).toThrow('Section « Parcours » : 11 blocs, 10 au plus');
    expect(collapsed('T'.repeat(150), 'S'.repeat(150), [])).toMatchObject({ title: { text: 'T'.repeat(150) } });
    expect(() => collapsed('Parcours', 'S'.repeat(151), [])).toThrow('texte de 151 caractères, 150 au plus');
    expect(() => collapsed('T'.repeat(151), 'résumé', [])).toThrow('texte de 151 caractères');
  });

  it('en-tête et contexte : lèvent au-delà des limites de Slack plutôt que de couper en silence (fil 30353)', () => {
    expect(header('H'.repeat(150))).toMatchObject({ text: { text: 'H'.repeat(150) } });
    expect(() => header('H'.repeat(151))).toThrow('En-tête : texte de 151 caractères, 150 au plus');
    expect(context('C'.repeat(2950))).toMatchObject({ elements: [{ text: 'C'.repeat(2950) }] });
    expect(() => context('C'.repeat(2951))).toThrow('Contexte : texte de 2951 caractères, 2950 au plus');
  });

  it('montants, nombres et taux à la française', () => {
    expect(fmtEur(1068.12)).toBe(`1${NNBSP}068,12${NBSP}€`);
    expect(fmtEur(-0.001)).toBe(`0,00${NBSP}€`);
    expect(fmtEur(-1234567.891)).toBe(`-1${NNBSP}234${NNBSP}567,89${NBSP}€`);
    expect(fmtCount(12345)).toBe(`12${NNBSP}345`);
    expect(fmtCount(undefined)).toBe(DASH);
    expect(fmtPct(1, 3)).toBe(`33,33${NBSP}%`);
    expect(fmtPct(1, 0)).toBe(DASH);
    expect(fmtPer100(1, 3)).toBe('33,33');
    expect(fmtPer100(1, 0)).toBe(DASH);
  });

  it('trois entrées au plus, le reste résumé', () => {
    expect(topEntries({ a: 1, b: 6, c: 0, d: 3, e: 2, f: 5, g: 4 })).toBe(
      `b${NBSP}6 · f${NBSP}5 · g${NBSP}4 · 3${NBSP}autres${NBSP}6`,
    );
    expect(topEntries({ a: 1, b: 2, c: 3, d: 4 })).toBe(`d${NBSP}4 · c${NBSP}3 · b${NBSP}2 · a${NBSP}1`);
  });

  it('un signal homonyme du prototype garde sa clé', () => {
    expect(signalsList({ constructor: 2, toString: 1 })).toBe(`2${NBSP}constructor · 1${NBSP}toString`);
  });
});

describe('non reconnus à extraits chargés', () => {
  it('rend le rapport sans lever, la ligne bornée, le reste passant dans « et N autres »', () => {
    const events = Array.from({ length: 10 }, (_, i) => unrecognized('facts', `${i}${'&<'.repeat(60)}`.slice(0, 120)));
    const rendered = render(events);
    const text = contexts(rendered).join('\n');
    expect(text).toContain('message');
    expect(text).toMatch(/… et \d+ autres/);
    expect(JSON.stringify(rendered.blocks)).not.toContain('&&');
  });
});
