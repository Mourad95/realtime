import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guideInstructions } from './guide-prompt';

/** Racine de hub/realtime, et préfixe de ses chemins dans les `// source:` (chemins depuis `ltm/`). */
const REPO_ROOT = join(__dirname, '../../../..');
const REALTIME = 'hub/realtime/';
/** Un chemin de ce dépôt cité en `// source:` (fichier avec ou sans extension, dossier ; sans point ni `/` final), et ses lignes (`:12`, `:12-30`, `:12,40-41`). */
const CITED_REALTIME = /hub\/realtime\/([\w./-]*[\w-])(?::(\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*))?/g;

/** Les allégations relevées fausses en recette (2026-11-19), et ce que le code établit à leur place. */
describe('faits du guide relevés dans le code', () => {
  const prompt = guideInstructions();

  it('un extrait n’est pas ralenti : la vitesse est la même sur l’extrait et sur le morceau entier', () => {
    expect(prompt).toContain('an excerpt is never slowed down on purpose');
  });

  it('« Transcribe it all » relance l’audio complet si le compte le peut, sinon montre les offres : le morceau entier reste une nouvelle conversion (2026-11-25)', () => {
    expect(prompt).toContain('an excerpt shows a "Transcribe it all" button');
    expect(prompt).toContain('it runs the whole piece again from the full audio at once (1 credit, nothing to import again)');
    expect(prompt).toContain('Without either, it shows the plans; once a plan is paid, the whole piece is run automatically');
    expect(prompt).not.toContain('it only opens the subscription section of the account');
    expect(prompt).toContain('the whole piece is a new conversion');
  });

  it('une partition se supprime depuis Mes partitions (menu « … », corbeille en Liste sur ordinateur, plusieurs à la fois), sans retour ni crédit rendu, copies de secours effacées après 15 jours (versions non courantes S3, relevé 2026-12-09 ; Mes partitions v2, 2026-11-25)', () => {
    expect(prompt).toContain('A score can be deleted from My scores: its "..." menu offers Delete (on a computer, in the List view, the bin button of its row does the same)');
    expect(prompt).toContain('several scores are deleted at once by ticking their boxes, then Delete in the bar at the bottom');
    expect(prompt).toContain('it cannot be undone and gives no credit back. A score whose transcription is still running is refused');
    expect(prompt).toContain('when several are deleted at once, the others are still deleted and a message tells how many could not be');
    expect(prompt).toContain('removes the scores from the lists at once and erases their files from our servers (our backup copies are erased in turn after 15 days);');
    expect(prompt).not.toMatch(/erased in turn after (?!15 days)/);
    expect(prompt).not.toContain('There is no button to delete or rename a score');
  });

  it('la durée de conservation suit l’abonnement : gardées tant qu’il est actif, 30 jours sinon, audio lourd toujours 30 jours, jamais « 35 jours » (conservation des abonnés, 2026-11-28)', () => {
    expect(prompt).toContain('stay as long as the subscription is active; a paused subscription loses nothing');
    expect(prompt).toContain('everything stays available 30 days after the conversion');
    expect(prompt).toContain('always last 30 days after the conversion, even with a subscription');
    expect(prompt).toContain('When a subscription ends, all the scores are deleted 30 days after its end');
    expect(prompt).not.toContain('35 days');
    expect(prompt).not.toContain('Files stay available 30 days after the conversion');
  });

  it('le piano roll a deux vues, Horizontal et Vertical (notes qui tombent), vertical par défaut partout ; la vidéo se télécharge puis se publie à la main, gardée 7 jours (réf 2c741d73, 2026-12-01)', () => {
    expect(prompt).toContain('the piano roll has two views, switched with Horizontal and Vertical in its toolbar or with the R key');
    expect(prompt).toContain('Vertical shows the notes falling onto a piano keyboard at the bottom');
    expect(prompt).toContain('the piano roll opens in Vertical, on a computer as on a phone');
    expect(prompt).toContain('A vertical falling-notes piano roll does exist: never say it does not.');
    expect(prompt).toContain('YouTube (horizontal), Shorts, Reels, TikTok (vertical, 9:16) or Square (Instagram, Facebook)');
    expect(prompt).toContain('then posts it on their channel or social networks themselves');
    expect(prompt).toContain('There is no share or publish button: never promise one.');
    expect(prompt).toContain('Videos stay 7 days in Download › Video of the transcription.');
    expect(prompt).not.toMatch(/videos always last 30 days/);
  });

  it('les projets se remplissent par le menu « … » ou la barre de sélection ; le glisser-déposer est réservé à l’ordinateur (Mes partitions v2, 2026-11-25)', () => {
    expect(prompt).toContain('New project, then the "..." menu of a score, Add to a project, or tick several and Add to project in the bar at the bottom');
    expect(prompt).toContain('on a computer, a score can also be dragged onto a project from the main list');
    expect(prompt).toContain('deleting a project keeps its scores');
    expect(prompt).not.toContain('then drag a score onto it or use its');
  });

  it('un instrument mal reconnu est une erreur de lecture, jamais le choix de l’app ou du mode (prod du 25/11, conv. 4920e5d2)', () => {
    expect(prompt).toContain('A conversion is an automatic reading of the audio and can be wrong');
    expect(prompt).toContain('believe them: say the recognition most likely got it wrong; never blame the app, the mode or their choice');
    expect(prompt).toContain('in the score editor the instrument and the name of a part can be changed');
    expect(prompt).toContain('An app for one instrument and an arrangement write only that instrument, on purpose');
  });

  it('pas de basse cinq cordes ni d’accordage BEAD', () => {
    expect(prompt).toContain('Five-string bass and BEAD tuning are not offered');
  });

  it('le menu du compte porte son nom affiché, et un abonné n’est jamais invité à s’abonner', () => {
    expect(prompt).toContain('the menu is named Account & subscription');
    expect(prompt).not.toContain('My account, My subscriptions');
    expect(prompt).toContain('never invite the user to subscribe');
  });

  it('le forfait pianogo du compte se nomme PianoGo Premium, sans crédit de conversion (recette du 2026-11-20)', () => {
    expect(prompt).toContain('plan pianogo is a PianoGo Premium subscription alone: call it PianoGo Premium, never pianogo');
    expect(prompt).toContain('it gives no conversion credit');
  });

  it('les crédits offerts ne viennent pas d’un abonnement impayé, et un impayé n’est pas actif (recette du 2026-11-20)', () => {
    expect(prompt).toContain('offered and bought credits, plus the monthly credits of a subscription that gives access');
    expect(prompt).toContain('A paused or on_hold subscription adds none: never say credits come from it');
    expect(prompt).toContain('this subscription gives no access and no monthly credit until the payment goes through (never that it is active or still covers anything)');
    expect(prompt).toContain('other credits may still be spendable and <credits> decides (here above 0: they can convert with them now in this app; otherwise wallet above 0: some credits can still be spent on at least one app, never promise which one); never call the subscription or the credits suspended');
    expect(prompt).toContain('When <account> status is on_hold and its plan covers this app (galaxy, universe, or solo with solo_app equal to <app>), the failed payment is the cause whatever the refusal: say so, never that the plan does not cover the app nor to buy a refill');
  });

  it('sans abonnement, 1 crédit ou un pack de 3 ; la recharge de 5 reste aux abonnés (prod du 12 au 21/11)', () => {
    expect(prompt).toContain('Without a subscription, credits can be bought too, by a one-time payment and with no subscription: 1 credit for one score, or a pack of 3');
    expect(prompt).not.toContain('credit for this score');
    expect(prompt).toContain('the refill of 5 is for subscribers only');
    expect(prompt).toContain('anyone else picks a plan or buys 1 or 3 credits without a subscription');
    expect(prompt).not.toContain('a subscriber buys a refill and anyone else picks a plan;');
  });

  it('pas de « bien sûr » repris ensuite : sans fait, le dire d’abord (prod du 12 au 21/11, question en turc)', () => {
    expect(prompt).toContain('never open with a yes ("of course", "sure") you then take back');
  });

  it('aucun bouton ni réglage hors des faits, et le remboursement passe par un humain', () => {
    expect(prompt).toContain('Never describe a button, link, menu, setting or limit that the facts do not name');
    expect(prompt).toContain('Refunds, withdrawal, Pass Culture');
    // « 7 days » n'est sourcé que pour la vidéo (VideoExport, TTL 7 jours) : nulle part ailleurs.
    expect(prompt).not.toMatch(/\b7 days\b(?! in Download › Video)/);
  });

  it('les questions des anciens chats HelpCrunch : micro PianoGo, impression, langues, conversion bloquée, compte existant, « cancel my account » (banc du 2026-11-20)', () => {
    expect(prompt).toContain('or the microphone, which listens to an acoustic or digital piano');
    expect(prompt).toContain('the score editor has a print button; the score view has none');
    expect(prompt).toContain('the Back to original button, at the top of the editor, brings back the whole original transcription');
    expect(prompt).toContain('the eye button on an instrument card hides that instrument');
    expect(prompt).toContain('the downloaded files keep every instrument');
    expect(prompt).toContain('No app rewrites a song for another ensemble');
    expect(prompt).toContain('the Note names tool shows or hides the note names afterwards');
    expect(prompt).toContain('Polish, Turkish, Hebrew and Vietnamese');
    expect(prompt).toContain('Running it again before it is stopped uses another credit');
    expect(prompt).toContain('BandConvert, FluteConvert, TrumpetConvert and OrganConvert may instead let a transcription that is still running finish, until six hours after it started, then stop it within the next half hour and give its credit back');
    expect(prompt).toContain('if it is still not finished an hour later, it is stopped automatically within the next half hour, even if its progress still moves');
    expect(prompt).toContain('while its file is sent or analysed, has used no credit and is closed after about six hours without activity');
    expect(prompt).not.toMatch(/progress (no longer|stops|does not|doesn't)/i);
    expect(prompt).toContain('Whoever talks to you is already signed in');
    expect(prompt).toContain('Never guess the cause of a problem the user reports');
    expect(prompt).toContain('also when they say "cancel my account"');
    expect(prompt).toContain('A request about their account, plan, subscription or payment is never out_of_scope.');
    expect(prompt).not.toContain('5-character');
    expect(prompt).not.toContain('To print, download the PDF');
  });

  it('« Download all » du centre et téléchargement groupé de Mes partitions : 20 partitions au plus, réglages par défaut, cadenas levé par un abonnement ou des crédits, choix gardé dans ce navigateur (téléchargement groupé, 2026-12-10)', () => {
    expect(prompt).toContain('Download all, in the download center (at the bottom of the formats column; on a phone, the All pill at the top)');
    expect(prompt).toContain('then Download in the bar at the bottom (on a phone, the download icon)');
    expect(prompt).toContain('Download (n), n being the number of files in the .zip');
    expect(prompt).toContain('20 scores at most at a time, each format with its default settings');
    expect(prompt).toContain('a format that none of the ticked scores unlocks (a subscription covering its app, or a conversion paid with credits) is locked, and the PDF stays free');
    expect(prompt).toContain('the choice is remembered in this browser');
    expect(prompt).not.toContain('without a subscription, a format that none of the ticked scores unlocks');
    expect(prompt).not.toContain('formats locked for subscribers and the video');
    expect(prompt).not.toContain('audio not ready yet, reserved for subscribers');
  });

  /**
   * Chaque fait de `FACTS` cite ses sources en commentaire machine (`// aide: slugs`, `// source: chemins ltm/`), lues par le
   * contrôle miroir centre d'aide ↔ guide de ltm-workspace. Les commentaires restent hors des chaînes : le prompt et
   * `GUIDE_PROMPT_VERSION` n'en dépendent pas.
   */
  it('chaque fait du guide cite ses sources dans le bloc de commentaires qui le précède', () => {
    const lines = readFileSync(join(__dirname, 'guide-prompt.ts'), 'utf8').split('\n');
    const start = lines.findIndex((line) => line.startsWith('const FACTS = ['));
    const end = lines.findIndex((line, i) => i > start && line.startsWith('].join'));
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    let facts = 0;
    for (let i = start + 1; i < end; i++) {
      if (!/^\s*['"`]- /.test(lines[i])) continue;
      facts++;
      const block: string[] = [];
      for (let j = i - 1; j > start && /^\s*\/\//.test(lines[j]); j--) block.push(lines[j].trim());
      const label = lines[i].trim().slice(0, 50);
      const aide = block.filter((line) => /^\/\/ aide: \S/.test(line));
      const source = block.filter((line) => /^\/\/ source: \S/.test(line));
      expect(aide.length + source.length, `aucune source pour « ${label} »`).toBeGreaterThan(0);
      expect(block.filter((line) => line.startsWith('// source: À RELEVER')), `source à relever pour « ${label} »`).toEqual([]);
      // Les chemins de ce dépôt, et leurs lignes, se vérifient ici ; ceux des autres dépôts, par
      // `aide-a-relire.py --introuvables` de ltm-workspace. Chaque chemin est repéré où qu'il soit dans
      // le commentaire : une source d'un autre dépôt ou une note entre parenthèses ne s'y colle pas.
      for (const line of source) {
        for (const [, rel, ranges] of line.matchAll(CITED_REALTIME)) {
          const file = join(REPO_ROOT, rel);
          expect(existsSync(file), `source introuvable pour « ${label} » : ${REALTIME}${rel}`).toBe(true);
          if (!ranges) continue;
          const count = readFileSync(file, 'utf8').replace(/\n$/, '').split('\n').length;
          for (const range of ranges.split(',')) {
            const [from, to = from] = range.split('-').map(Number);
            expect(from >= 1 && from <= to && to <= count, `lignes ${range} hors de ${REALTIME}${rel} (${count} lignes) pour « ${label} »`).toBe(true);
          }
        }
      }
      for (const line of aide) {
        for (const slug of line.slice('// aide: '.length).split(',').map((part) => part.trim())) {
          expect(slug, `slug d'aide invalide pour « ${label} »`).toMatch(/^[a-z0-9-]+$/);
        }
      }
    }
    expect(facts).toBeGreaterThan(0);
  });
});
