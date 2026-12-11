import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { blockedMessage, type FeedJournal, turnMessage, undoneMessage, withFeed } from './feed';
import { COMMAND_LABELS } from './feed-labels';
import type { JournalEntry } from './journal';
import type { SlackMessage } from './slack/slack-webhook';

const AT = new Date('2026-11-09T10:15:00Z');

function entry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    at: AT,
    userId: '6650aa11bb22cc33dd44ee55',
    requestId: '0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b',
    conversationId: 'aa11bb22-cc33-4d44-8e55-ff6677889900',
    history: 2,
    lang: 'fr',
    app: 'pianoconvert',
    plan: 'galaxy',
    catalogVersion: '8b3343ec',
    model: 'claude-haiku-5-5',
    shape: { measures: 32, parts: ['piano', 'violin'], selection: { notes: 12, measures: 4 }, notesSent: 0 },
    usage: { input: 1000, cacheRead: 0, cacheWrite: 0, output: 200 },
    costUsd: 0.00214,
    latencyMs: 2430,
    result: 'commands',
    commands: ['transpose'],
    answer: JSON.stringify([{ command: 'transpose', target: { scope: 'measures', fromMeasure: 3, toMeasure: 8 }, params: { semitones: 2 } }]),
    request: 'Monte les mesures 3 à 8 d’un ton',
    ...overrides,
  };
}

/** Tout le texte d'un message, blocs compris, pour vérifier ce qu'un lecteur voit. */
const textOf = (message: SlackMessage) => JSON.stringify(message);

describe('turnMessage', () => {
  it('montre la demande, ce que Chopy a fait, et le contexte du tour', () => {
    const message = turnMessage(entry(), 'PROD');
    const text = textOf(message);
    expect(message.text).toBe('Chopy · pianoconvert : Monte les mesures 3 à 8 d’un ton');
    expect(text).toContain('✏️ Chopy a modifié la partition');
    expect(text).toContain('> Monte les mesures 3 à 8 d’un ton');
    expect(text).toContain('• Transposer mesures 3–8 · semitones 2');
    expect(text).toContain('forfait galaxy · pianoconvert · sélection 4 mesures');
    expect(text).toContain('0,0021 $');
    expect(text).toContain('2,4 s');
    expect(text).toContain('réf `0f1e2d3c`');
    expect(text).toContain('conv. `aa11bb22`');
    expect(text).not.toContain('[PREPROD]');
  });

  it('l’adresse du compte ouvre la ligne de contexte ; sans adresse, la ligne commence au forfait', () => {
    expect(textOf(turnMessage(entry({ email: 'ada@example.com' }), 'PROD'))).toContain('`ada@example.com` · forfait galaxy · pianoconvert');
    expect(textOf(blockedMessage(entry({ email: 'ada@example.com', result: 'blocked', code: 'quota_hour' }), 'PROD'))).toContain('`ada@example.com` · forfait galaxy');
    // En code : ni `_` ni `*` ne deviennent italique ou gras, un accent grave ne ferme pas le span.
    expect(textOf(turnMessage(entry({ email: 'marie_dupont_75*x*`&<@example.com' }), 'PROD'))).toContain("`marie_dupont_75*x*'&amp;&lt;@example.com` · forfait");
  });

  it('les caractères invisibles de l’adresse se montrent, et sa longueur reste bornée', () => {
    const spoof = 'ada\u202e\u200c\u3164\u2800\n@example.com';
    expect(textOf(turnMessage(entry({ email: spoof }), 'PROD'))).toContain('`ada‹U+202E›‹U+200C›‹U+3164›‹U+2800›‹U+000A›@example.com` · forfait');
    expect(textOf(turnMessage(entry({ email: `${'a'.repeat(400)}@example.com` }), 'PROD'))).toContain(`\`${'a'.repeat(300)}…\` · forfait`);
  });

  it('ne montre jamais l’identifiant HUB ; la forme de la partition, la langue et l’historique restent au journal', () => {
    const text = textOf(turnMessage(entry(), 'PROD'));
    expect(text).not.toContain('6650aa11bb22cc33dd44ee55');
    expect(text).not.toContain('32 mesures');
    expect(text).not.toContain('violin');
    expect(text).not.toContain('échanges avant');
  });

  it('préfixe hors production', () => {
    expect(turnMessage(entry(), 'PREPROD').text).toMatch(/^\[PREPROD\] /);
    expect(textOf(turnMessage(entry(), 'PREPROD'))).toContain('[PREPROD] ✏️');
  });

  it('masque e-mails, numéros et liens, échappe le balisage Slack', () => {
    const text = textOf(turnMessage(entry({ request: 'écris à jo@ex.com <@U123> & https://x.io' }), 'PROD'));
    expect(text).toContain('écris à [email] &lt;@U123&gt; &amp; [url]');
    expect(text).not.toContain('jo@ex.com');
  });

  it('cite chaque ligne d’une demande sur plusieurs lignes', () => {
    expect(textOf(turnMessage(entry({ request: 'ligne 1\nligne 2' }), 'PROD'))).toContain('> ligne 1\\n> ligne 2');
  });

  it('une réponse tronquée, illisible en JSON, se résume aux noms des commandes', () => {
    const text = textOf(turnMessage(entry({ answer: '[{"command":"transpose","par', commands: ['transpose', 'add_dynamics'] }), 'PROD'));
    expect(text).toContain('Transposer');
    expect(text).toContain('`add_dynamics`');
  });

  it('au-delà de 10 commandes, le reste se compte', () => {
    const many = Array.from({ length: 13 }, () => ({ command: 'set_tempo', target: { scope: 'all' } }));
    const text = textOf(turnMessage(entry({ answer: JSON.stringify(many) }), 'PROD'));
    expect(text.match(/Changer le tempo toute la partition/g)).toHaveLength(10);
    expect(text).toContain('… et 3 autres');
  });

  it('les cibles se lisent en français', () => {
    const answer = JSON.stringify([
      { command: 'a', target: { scope: 'selection' } },
      { command: 'b', target: { scope: 'part', part: 2 } },
      { command: 'c', target: { scope: 'measures', fromMeasure: 5 } },
      { command: 'd' },
    ]);
    const text = textOf(turnMessage(entry({ answer }), 'PROD'));
    expect(text).toContain('`a` sélection');
    expect(text).toContain('`b` partie 2');
    expect(text).toContain('`c` mesure 5');
    expect(text).toContain('`d`');
  });

  it('les cibles et les notes écrites du piano roll se lisent comme celles de la partition', () => {
    const answer = JSON.stringify([
      { command: 'a', target: { scope: 'bars', fromBar: 3, toBar: 5 } },
      { command: 'b', target: { scope: 'track', track: 2 } },
      { command: 'c', target: { scope: 'bars', fromBar: 7, track: 4 } },
      { command: 'write_notes', params: { track: 2, bars: [{ bar: 4, notes: 'C4/q' }] } },
      { command: 'd', target: { scope: 'all', piece: 'hihat-closed' } },
      { command: 'e', target: { scope: 'track', track: 1, fromPitch: 36, toPitch: 48 } },
      { command: 'f', target: { scope: 'track', track: 1, fromPitch: 60 } },
      { command: 'g', target: { scope: 'all', toPitch: 47 } },
    ]);
    const text = textOf(turnMessage(entry({ answer }), 'PROD'));
    expect(text).toContain('`a` mesures 3–5');
    expect(text).toContain('`b` piste 2');
    expect(text).toContain('`c` mesure 7, piste 4');
    expect(text).toContain('piste 2, mes. 4 : `C4/q`');
    expect(text).toContain('`d` toute la partition, pièce `hihat-closed`');
    expect(text).toContain('`e` piste 1, hauteurs 36–48');
    expect(text).toContain('`f` piste 1, hauteurs ≥ 60');
    expect(text).toContain('`g` toute la partition, hauteurs ≤ 47');
  });

  it('une précision demandée, un refus, une réponse invalide, une erreur du fournisseur se nomment', () => {
    expect(textOf(turnMessage(entry({ result: 'clarify', code: 'ambiguous', question: 'Quelle portée ?', commands: undefined, answer: undefined }), 'PROD'))).toMatch(/❓.*Chopy : « Quelle portée \? »/s);
    expect(textOf(turnMessage(entry({ result: 'refuse', code: 'out_of_scope', commands: undefined, answer: undefined }), 'PROD'))).toMatch(/🙅.*hors du champ de l’éditeur/s);
    expect(textOf(turnMessage(entry({ result: 'refuse', code: 'unsupported', commands: undefined, answer: undefined }), 'PROD'))).toContain('pas encore possible');
    expect(textOf(turnMessage(entry({ result: 'invalid', commands: undefined, answer: undefined }), 'PROD'))).toContain('⚠️');
    expect(textOf(turnMessage(entry({ result: 'refusal', code: 'cyber', commands: undefined, answer: undefined }), 'PROD'))).toMatch(/🛑.*`cyber`/s);
    expect(['HTTP 529', 'deadline'].map((code) => textOf(turnMessage(entry({ result: 'provider_error', code, usage: null, costUsd: 0, commands: undefined, answer: undefined }), 'PROD')))).toEqual([expect.stringMatching(/🔥.*HTTP 529/s), expect.stringMatching(/^(?![\s\S]*🔥)[\s\S]*⏱️ Tour hors délai/)]);
  });

  it('un nouvel essai le dit, un tour sans contexte facultatif reste lisible', () => {
    const text = textOf(turnMessage(entry({ retry: 'invalid_params', app: undefined, lang: undefined, conversationId: undefined, shape: { measures: 1, parts: [], selection: null, notesSent: 3 } }), 'PROD'));
    expect(text).toContain('2e essai : paramètres invalides');
    expect(text).toContain('Chopy : Monte');
    expect(text).not.toContain('sélection');
    expect(text).not.toContain('conv.');
    expect(textOf(turnMessage(entry({ retry: 'code_futur' }), 'PROD'))).toContain('2e essai : `code_futur`');
  });

  it('un texte fait de caractères à échapper tient dans un bloc, sans entité coupée', () => {
    const message = turnMessage(entry({ request: '&'.repeat(5000), answer: JSON.stringify(Array.from({ length: 10 }, () => ({ command: 'x', params: { t: '<'.repeat(500) } }))) }), 'PROD');
    for (const block of message.blocks as { text?: { text: string } }[]) expect(block.text?.text.length ?? 0).toBeLessThanOrEqual(3000);
    expect(JSON.stringify(message)).not.toMatch(/&a?m?p?…|&l?t?…/);
  });

  it('une demande de mille lignes tient dans son bloc', () => {
    const message = turnMessage(entry({ request: 'a\n'.repeat(1500) }), 'PROD');
    for (const block of message.blocks as { text?: { text: string } }[]) expect(block.text?.text.length ?? 0).toBeLessThanOrEqual(3000);
  });

  it('un contexte démesuré se coupe, une question sans code est la question générique', () => {
    const message = turnMessage(entry({ shape: { measures: 1, parts: Array.from({ length: 400 }, () => 'contrebasse'), selection: null, notesSent: 0 } }), 'PROD');
    const context = (message.blocks as { elements?: { text: string }[] }[])[2]?.elements?.[0]?.text ?? '';
    expect(context.length).toBeLessThanOrEqual(3000);
    expect(textOf(turnMessage(entry({ result: 'clarify', code: undefined, commands: undefined, answer: undefined }), 'PROD'))).toContain('Chopy : « Pouvez-vous préciser ? Quelles mesures, quel instrument ? »');
  });

  it('une très longue demande se coupe', () => {
    const message = turnMessage(entry({ request: 'x'.repeat(5000) }), 'PROD');
    expect(textOf(message).length).toBeLessThan(4000);
    expect(textOf(message)).toContain('…');
  });

  it('une réponse say se cite, masquée comme la demande (spec analyse §4.4)', () => {
    const say = 'Sol majeur, cadence mesure 8. Mon prof jo@ex.com au 06 12 34 56 78 & <@U1>.';
    const text = textOf(turnMessage(entry({ result: 'say', commands: undefined, answer: say }), 'PROD'));
    expect(text).toMatch(/💬.*Chopy : « Sol majeur, cadence mesure 8\. Mon prof \[email\] au \[tel\] &amp; &lt;@U1&gt;\. »/s);
    expect(text).not.toContain('jo@ex.com');
    expect(text).not.toContain('12 34 56');
  });

  it('une réponse du guide a son titre et nomme l’offre proposée et l’app conseillée', () => {
    const text = textOf(turnMessage(entry({ capability: 'score.guide', result: 'say', code: 'galaxy', commands: undefined, answer: 'Le PDF est gratuit.' }), 'PROD'));
    expect(text).toContain('🧭 Chopy guide sur le service');
    expect(text).toContain('Chopy : « Le PDF est gratuit. »\\nOffre proposée : galaxy');
    expect(textOf(turnMessage(entry({ result: 'say', code: 'galaxy', commands: undefined, answer: 'Sol majeur.' }), 'PROD'))).not.toContain('Offre proposée');
    expect(textOf(turnMessage(entry({ capability: 'score.guide', result: 'say', code: 'none+bandconvert', commands: undefined, answer: 'Prenez BandConvert.' }), 'PROD'))).toContain('Offre proposée : none\\nApp conseillée : bandconvert');
  });

  it('une réponse say de 1 200 caractères tient dans son bloc', () => {
    const message = turnMessage(entry({ result: 'say', commands: undefined, answer: '&'.repeat(1200) }), 'PROD');
    for (const block of message.blocks as { text?: { text: string } }[]) expect(block.text?.text.length ?? 0).toBeLessThanOrEqual(3000);
    expect(JSON.stringify(message)).not.toMatch(/&a?m?p?…/);
  });

  it('une réponse say rejetée nomme son motif et montre le texte sans ce qui le cachait', () => {
    const message = turnMessage(entry({ result: 'invalid', code: 'say_invisible', commands: undefined, answer: 'Visitez ht\u200btps://promo.shop\u202e\nmaintenant `x` *gras*' }), 'PROD');
    const outcome = (message.blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    expect(textOf(message)).toMatch(/⚠️.*contrôle du texte/s);
    expect(outcome).toContain('caractère invisible (`say_invisible`)');
    expect(outcome).toContain("`Visitez [url] maintenant 'x' *gras*`");
    expect(outcome).not.toMatch(/[\u200b\u202e\n]/);
  });

  it('une réponse say rejetée en pleine chasse se montre sous sa forme compatible, masquée', () => {
    const outcome = (turnMessage(entry({ result: 'invalid', code: 'say_link', commands: undefined, answer: 'ｈｔｔｐｓ://promo.shop' }), 'PROD').blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    expect(outcome).toContain('lien (`say_link`)');
    expect(outcome).toContain('`[url]`');
  });

  it('une réponse de l’Analyse arrêtée par sa garde nomme son motif ; un renvoi vers Modifier se titre', () => {
    const guarded = turnMessage(entry({ result: 'invalid', code: 'guard_vendor', commands: undefined, answer: 'I run on anthropic' }), 'PROD');
    expect(textOf(guarded)).toMatch(/⚠️.*contrôle du texte.*nom du fournisseur \(`guard_vendor`\)/s);
    expect(textOf(turnMessage(entry({ result: 'reroute', code: 'edit', commands: undefined, answer: undefined }), 'PROD'))).toMatch(/↪️ Chopy renvoie vers Modifier.*passe à Modifier/s);
    expect(textOf(turnMessage(entry({ result: 'refuse', code: 'not_understood', commands: undefined, answer: undefined }), 'PROD'))).toContain('question non comprise');
  });

  it('la phrase de l’Édition remplace la question du code ; sur un refus, elle suit la raison (spec 2026-11-15)', () => {
    const outcome = (over: Partial<JournalEntry>) => (turnMessage(entry({ commands: undefined, answer: undefined, ...over }), 'PROD').blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    const asked = outcome({ result: 'clarify', code: 'which_notes', answer: 'Quelles mesures veux-tu passer en bémols ?' });
    expect(asked).toBe('Chopy : « Quelles mesures veux-tu passer en bémols ? »');
    const refused = outcome({ result: 'refuse', code: 'unsupported', answer: 'Le bouton Annuler défait la dernière modification.' });
    expect(refused).toMatch(/^Raison : .+\nChopy : « Le bouton Annuler défait la dernière modification\. »$/);
    expect(outcome({ result: 'refuse', code: 'unsupported' })).not.toContain('Chopy :');
  });

  it('une phrase de l’Édition rejetée montre son motif et son texte, sous la question ou la raison lue à l’écran', () => {
    const outcome = (over: Partial<JournalEntry>) => (turnMessage(entry({ commands: undefined, ...over }), 'PROD').blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    const asked = outcome({ result: 'clarify', code: 'which_notes', sayRejected: 'say_code', answer: 'clarify which_notes' });
    expect(asked).toMatch(/^Chopy : « .+ »\nPhrase rejetée : .+\(`say_code`\) · `clarify which_notes`$/);
    const refused = outcome({ result: 'refuse', code: 'unsupported', sayRejected: 'say_futur', answer: 'x' });
    expect(refused).toContain('Phrase rejetée : `say_futur` · `x`');
  });

  it('la phrase d’une modification suit les commandes ; rejetée, son motif et son texte (§2.2 bis)', () => {
    const outcome = (over: Partial<JournalEntry>) => (turnMessage(entry({ result: 'commands', commands: ['set_tempo'], answer: JSON.stringify([{ command: 'set_tempo', params: { bpm: 90 } }]), ...over }), 'PROD').blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    expect(outcome({ say: 'Tempo passé à 90.' })).toMatch(/^• .+\nChopy : « Tempo passé à 90\. »$/);
    expect(outcome({ say: 'J’ai appelé set_tempo.', sayRejected: 'say_code' })).toMatch(/\nPhrase rejetée : .+\(`say_code`\) · `J’ai appelé set_tempo\.`$/);
    expect(outcome({})).not.toContain('Chopy :');
  });

  it('un aiguillage se titre et nomme son profil', () => {
    const routed = textOf(turnMessage(entry({ result: 'route', code: 'both', capability: 'score.route', commands: undefined, answer: undefined }), 'PROD'));
    expect(routed).toMatch(/🔀 Chopy aiguille la demande.*Profil : both/s);
  });

  it('un motif de rejet inconnu se montre en code, un rejet du juge garde son titre', () => {
    expect(textOf(turnMessage(entry({ result: 'invalid', code: 'say_futur', commands: undefined, answer: 'x' }), 'PROD'))).toContain('`say_futur`');
    expect(textOf(turnMessage(entry({ result: 'invalid', calls: '[]', commands: undefined, answer: undefined }), 'PROD'))).toMatch(/⚠️ Réponse de Chopy rejetée par le juge.*Appels rejetés/s);
  });

  it('une sortie illisible (aiguilleur, Analyse) montre le texte reçu, pas des appels', () => {
    const routed = textOf(turnMessage(entry({ result: 'invalid', capability: 'score.route', calls: undefined, commands: undefined, answer: 'edit' }), 'PROD'));
    expect(routed).toContain('Sortie illisible : `edit`');
    expect(routed).not.toContain('Appels rejetés');
    expect(textOf(turnMessage(entry({ result: 'invalid', calls: undefined, commands: undefined, answer: undefined }), 'PROD'))).toContain('Sortie illisible.');
  });
});

describe('libellés du fil', () => {
  const commandsOf = (answer: unknown[]) => textOf(turnMessage(entry({ answer: JSON.stringify(answer) }), 'PROD'));

  it('la question de Chopy se lit en clair, par son code', () => {
    const clarify = (code: string) => textOf(turnMessage(entry({ result: 'clarify', code, commands: undefined, answer: undefined }), 'PROD'));
    expect(clarify('which_notes')).toContain('Chopy : « Quelles notes ? Donnez les mesures. »');
    expect(clarify('lyric_change')).toContain('Quelle mesure, et quels mots ?');
    expect(clarify('which_notes')).not.toContain('`which_notes`');
    for (const code of ['other', 'ambiguous', 'code_futur', 'constructor']) expect(clarify(code)).toContain('Chopy : « Pouvez-vous préciser ? Quelles mesures, quel instrument ? »');
  });

  it('une question libre de l’ancien catalogue tient sur une ligne', () => {
    const text = turnMessage(entry({ result: 'clarify', question: 'Laquelle ?\n• Effacer', commands: undefined, answer: undefined }), 'PROD');
    expect(textOf(text)).toContain('Chopy : « Laquelle ? • Effacer »');
  });

  it('les notes écrites se lisent mesure par mesure, au-delà de trois mesures le reste se compte', () => {
    const bars = Array.from({ length: 5 }, (_, index) => ({ measure: 9 + index, notes: 'E5/h F5/q F5/q' }));
    const text = commandsOf([{ command: 'write_notes', params: { part: 1, staff: 2, bars } }]);
    expect(text).toContain('• Écrire des notes · partie 1, portée 2, mes. 9 : `E5/h F5/q F5/q`, mes. 10 : `E5/h F5/q F5/q`, mes. 11');
    expect(text).toContain('… et 2 autres mesures');
    expect(text).not.toContain('\\"bars\\"');
  });

  it('une mesure ou des notes hors format restent en code, bornées', () => {
    const text = commandsOf([{ command: 'write_notes', params: { part: 1, staff: 1, bars: [{ measure: '<!channel>', notes: 'C4/q '.repeat(40) }] } }]);
    expect(text).not.toContain('<!channel>');
    expect(text).toContain('mes. `&lt;!channel&gt;`');
    expect(text).toMatch(/`(C4\/q ){8}…`/);
  });

  it('une valeur texte ne sort ni de sa ligne ni de son code', () => {
    const text = commandsOf([{ command: 'set_title', target: { scope: 'all' }, params: { title: 'Foo\n• Effacer *tout*' } }]);
    expect(text).toContain('• Changer le titre toute la partition · title `Foo • Effacer *tout*`');
    expect(text).not.toContain('Foo\\n');
  });

  it('un tour de seule lecture ne se titre pas comme une modification', () => {
    const read = (commands: string[]) => textOf(turnMessage(entry({ commands, answer: JSON.stringify(commands.map((command) => ({ command }))) }), 'PROD'));
    expect(read(['read_notes'])).toContain('👀 Chopy relit des notes avant d’écrire');
    expect(read(['read_notes'])).not.toContain('a modifié');
    expect(read(['add_measures', 'read_notes'])).toContain('✏️ Chopy a modifié la partition');
  });

  it('une cible hors format reste en code, sur une ligne', () => {
    const text = commandsOf([
      { command: 'add_part', target: { scope: 'part', part: '<!channel>' } },
      { command: 'transpose', target: { scope: 'measures', fromMeasure: '*x*\n• Effacer', toMeasure: 4 } },
    ]);
    expect(text).not.toContain('<!channel>');
    expect(text).toContain('• Ajouter une partie partie `&lt;!channel&gt;`');
    expect(text).toContain('• Transposer mesures `*x* • Effacer`–4');
  });

  it('une clé hors format va en code, au-delà de huit paramètres le reste se compte', () => {
    const params = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`k${index}`, index]));
    const text = commandsOf([{ command: 'insert_note', params: { ...params, '*gras*\n• Effacer': 1 } }]);
    expect(text).toContain('k7 7, … et 3 autres');
    expect(text).not.toContain('k8 8');
    const odd = commandsOf([{ command: 'set_title', params: { '*gras*\n• Effacer': 1 } }]);
    expect(odd).toContain('· `*gras* • Effacer` 1');
  });

  it('une valeur absente se dit par un tiret, jamais « undefined »', () => {
    const text = commandsOf([{ command: 'write_notes', params: { part: 1, bars: [{ measure: 9 }, 'x'] } }]);
    expect(text).toContain('mes. 9 : —, mes. — : —');
    expect(text).not.toContain('undefined');
  });

  it('une coupe ne sépare jamais les deux moitiés d’un emoji', () => {
    const text = turnMessage(entry({ answer: JSON.stringify([{ command: 'set_title', params: { title: `${'a'.repeat(59)}🎹🎹` } }]) }), 'PROD');
    const line = (text.blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    expect(line).toContain(`\`${'a'.repeat(59)}…\``);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(line)).toBe(false);
  });

  it('un élément hors format de la réponse ne fait pas disparaître le tour', () => {
    const text = commandsOf([null, 'transpose', { command: 'set_title', params: null }]);
    expect(text).toContain('• —\\n• Transposer\\n• Changer le titre"');
  });

  it('une réponse trop longue se compte au lieu de se couper en pleine ligne', () => {
    const long = { command: 'insert_note', params: Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`k${index}`, 'x'.repeat(60)])) };
    const message = turnMessage(entry({ answer: JSON.stringify(Array.from({ length: 17 }, () => long)) }), 'PROD');
    const section = (message.blocks as { text?: { text: string } }[])[1]?.text?.text ?? '';
    expect(section.length).toBeLessThanOrEqual(2900);
    expect(section).toMatch(/… et \d+ autres commandes$/);
    expect(section).toContain('… et 5 autres');
    expect((section.match(/`/g) ?? []).length % 2).toBe(0);
    expect(commandsOf([{ command: 'insert_note', params: { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9 } }])).toContain('h 8, … et 1 autre"');
  });

  it('une commande au nom d’une clé du prototype s’affiche en code', () => {
    expect(commandsOf([{ command: 'constructor' }])).toContain('• `constructor`');
  });

  it('un interrupteur allumé va de soi, éteint il se dit', () => {
    expect(commandsOf([{ command: 'auto_fingering', target: { scope: 'selection' }, params: { on: true } }])).toContain('"• Doigté automatique sélection"');
    expect(commandsOf([{ command: 'set_mark', target: { scope: 'selection' }, params: { mark: 'stacc', on: false } }])).toContain('• Poser un signe sélection · retrait, mark `stacc`');
  });

  it('chaque commande de chaque catalogue a son libellé', () => {
    const dir = join(__dirname, 'catalog', 'catalogs');
    const names = new Set(readdirSync(dir).flatMap((file) => (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { commands: { name: string }[] }).commands.map(({ name }) => name)));
    const missing = [...names].filter((name) => !['clarify', 'refuse'].includes(name) && !COMMAND_LABELS[name]);
    expect(missing).toEqual([]);
  });
});

describe('blockedMessage et undoneMessage', () => {
  it('nomme la raison d’un refus avant le modèle', () => {
    const text = textOf(blockedMessage(entry({ result: 'blocked', code: 'quota_exceeded', usage: null, costUsd: 0, latencyMs: 0 }), 'PROD'));
    expect(text).toContain('⛔ Demande arrêtée avant Chopy');
    expect(text).toContain('forfait du mois épuisé');
    expect(text).toContain('> Monte');
    expect(textOf(blockedMessage(entry({ result: 'blocked', code: 'inconnu' }), 'PROD'))).toContain('`inconnu`');
  });

  it('l’annulation renvoie au tour par sa référence', () => {
    expect(undoneMessage('0f1e2d3c-4b5a-4987-8a6b-5c4d3e2f1a0b', 'PREPROD').text).toBe('[PREPROD] ↩️ Modification réf `0f1e2d3c` annulée par l’utilisateur');
  });
});

function journal() {
  return { record: vi.fn<FeedJournal['record']>(async () => {}), recordBlocked: vi.fn<FeedJournal['recordBlocked']>(async () => {}), mark: vi.fn<FeedJournal['mark']>(async () => {}) };
}

describe('withFeed', () => {
  it('journalise puis poste chaque tour, sans attendre Slack', async () => {
    const inner = journal();
    let release: () => void = () => {};
    const post = vi.fn<(message: SlackMessage) => Promise<void>>(() => new Promise<void>((resolve) => (release = resolve)));
    const feed = withFeed(inner, post, 'PROD');
    await feed.record(entry());
    expect(inner.record).toHaveBeenCalledWith(entry());
    expect(post).toHaveBeenCalledTimes(1);
    release();
  });

  it('un échec de Slack ou du formatage ne touche jamais la demande', async () => {
    const inner = journal();
    const feed = withFeed(inner, vi.fn<(message: SlackMessage) => Promise<void>>(async () => Promise.reject(new Error('down'))), 'PROD');
    await expect(feed.record(entry())).resolves.toBeUndefined();
    const broken = { ...entry(), shape: undefined } as unknown as JournalEntry;
    await expect(feed.record(broken)).resolves.toBeUndefined();
    expect(inner.record).toHaveBeenCalledTimes(2);
  });

  it('une erreur du journal remonte comme avant ; le tour est quand même posté', async () => {
    const inner = journal();
    inner.record.mockRejectedValueOnce(new Error('mongo'));
    const post = vi.fn<(message: SlackMessage) => Promise<void>>(async () => {});
    await expect(withFeed(inner, post, 'PROD').record(entry())).rejects.toThrow('mongo');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('un refus avant le modèle se poste une fois par compte, raison et heure', async () => {
    const inner = journal();
    const post = vi.fn<(message: SlackMessage) => Promise<void>>(async () => {});
    const feed = withFeed(inner, post, 'PROD');
    const blocked = entry({ result: 'blocked', code: 'quota_hour' });
    await feed.recordBlocked(blocked);
    await feed.recordBlocked({ ...blocked, at: new Date('2026-11-09T10:59:00Z') });
    await feed.recordBlocked({ ...blocked, code: 'quota_day' });
    await feed.recordBlocked({ ...blocked, userId: 'autre' });
    await feed.recordBlocked({ ...blocked, at: new Date('2026-11-09T11:00:00Z') });
    expect(inner.recordBlocked).toHaveBeenCalledTimes(5);
    expect(post).toHaveBeenCalledTimes(4);
  });

  it('un aiguillage réussi se journalise sans se poster : le profil appelé ensuite poste le tour ; son refus se poste', async () => {
    const inner = journal();
    const post = vi.fn<(message: SlackMessage) => Promise<void>>(async () => {});
    const feed = withFeed(inner, post, 'PROD');
    await feed.record(entry({ result: 'route', code: 'edit', capability: 'score.route' }));
    expect(inner.record).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    await feed.record(entry({ result: 'refuse', code: 'out_of_scope', capability: 'score.route' }));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('une annulation se poste ; une modification appliquée, non (issue attendue d’un tour à commandes)', async () => {
    const inner = journal();
    const post = vi.fn<(message: SlackMessage) => Promise<void>>(async () => {});
    const feed = withFeed(inner, post, 'PROD');
    await feed.mark('u', 'r', 'appliedAt', AT);
    expect(post).not.toHaveBeenCalled();
    await feed.mark('u', 'r', 'undoneAt', AT);
    await feed.mark('u', 'r', 'undoneAt', AT);
    expect(post).toHaveBeenCalledTimes(1);
    expect(inner.mark).toHaveBeenCalledTimes(3);
  });
});
