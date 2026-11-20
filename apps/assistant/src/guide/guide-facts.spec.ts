import { describe, expect, it } from 'vitest';
import { guideInstructions } from './guide-prompt';

/** Les allégations relevées fausses en recette (2026-11-19), et ce que le code établit à leur place. */
describe('faits du guide relevés dans le code', () => {
  const prompt = guideInstructions();

  it('un extrait n’est pas ralenti : la vitesse est la même sur l’extrait et sur le morceau entier', () => {
    expect(prompt).toContain('an excerpt is never slowed down on purpose');
  });

  it('le lien « Transcribe in full » ouvre la section abonnement et ne relance rien : le morceau entier est une nouvelle conversion', () => {
    expect(prompt).toContain('it only opens the subscription section of the account, it does not run anything again');
    expect(prompt).toContain('never give it as a way to get the rest of the piece');
    expect(prompt).toContain('the whole piece is a new conversion');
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

  it('aucun bouton ni réglage hors des faits, et le remboursement passe par un humain', () => {
    expect(prompt).toContain('Never describe a button, link, menu, setting or limit that the facts do not name');
    expect(prompt).toContain('Refunds, withdrawal, Pass Culture');
    expect(prompt).not.toContain('7 days');
  });

  it('les questions des anciens chats HelpCrunch : micro PianoGo, impression, langues, conversion bloquée, compte existant, « cancel my account » (banc du 2026-11-20)', () => {
    expect(prompt).toContain('or the microphone, which listens to an acoustic or digital piano');
    expect(prompt).toContain('the score editor has a print button; the score view has none');
    expect(prompt).toContain('Polish, Turkish, Hebrew and Vietnamese');
    expect(prompt).toContain('running it again before that uses another credit');
    expect(prompt).toContain('Whoever talks to Chopy is already signed in');
    expect(prompt).toContain('Never guess the cause of a problem the user reports');
    expect(prompt).toContain('also when they say "cancel my account"');
    expect(prompt).toContain('A request about their account, plan, subscription or payment is never out_of_scope.');
    expect(prompt).not.toContain('5-character');
    expect(prompt).not.toContain('To print, download the PDF');
  });
});
