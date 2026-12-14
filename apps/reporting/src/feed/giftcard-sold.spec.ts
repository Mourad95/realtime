import { describe, expect, it, vi } from 'vitest';
import { MemoryFeedStore } from '../../test/memory-feed-store';
import type { SlackMessage } from '../slack/slack-webhook';
import { FEED_MAX_AGE_MS, runFeedTick, type FeedAlerts, type FeedDeps } from './feed-run';
import type { RawFact } from './feed-store';
import { giftCardSoldText, parseGiftCardSold } from './giftcard-sold';

const NOW = new Date('2026-12-10T10:00:00Z');

function sale(id: string, payload: Record<string, unknown> = {}, occurredAt = NOW): RawFact {
  return {
    _id: id,
    type: 'giftcard.sold',
    occurredAt,
    recordedAt: occurredAt,
    relay: 'journal',
    source: 'stripe',
    payload: {
      account: 'hub',
      paymentIntentId: 'pi_3UknnVDF7AdmiGB5',
      title: 'Carte Virtuose - 6 mois',
      quantity: 1,
      amount: 5279,
      currency: 'eur',
      giftUpOrderId: 'QZ7K4M',
      ...payload,
    },
  };
}

const textOf = (raw: RawFact) => {
  const fact = parseGiftCardSold(raw);
  if (!fact) throw new Error('fait hors contrat');
  return giftCardSoldText(fact);
};

describe('giftCardSoldText', () => {
  it('annonce la carte, son app, son montant et sa commande Gift Up', () => {
    expect(textOf(sale('g1'))).toBe('🎁 Carte cadeau vendue *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁\nCommande Gift Up QZ7K4M');
  });

  it('une carte nommant son offre de transcription est GalaxyConvert ; plusieurs cartes sont comptées', () => {
    const text = textOf(sale('g1', { title: 'Carte SOLO - 12 mois', quantity: 2, amount: 12000, giftUpOrderId: undefined }));
    expect(text).toBe('🎁 2 cartes cadeaux vendues *Carte SOLO - 12 mois* sur *GalaxyConvert* · 120,00 € 🎁');
  });

  it('sans titre, ni titre ni app ; une devise sans décimale garde son unité', () => {
    expect(textOf(sale('g1', { title: undefined, currency: 'jpy', amount: 3000, giftUpOrderId: undefined }))).toBe(
      '🎁 Carte cadeau vendue · 3000 ¥ 🎁',
    );
  });

  it('une devise à trois décimales compte en millièmes et les affiche', () => {
    expect(textOf(sale('g1', { title: undefined, currency: 'kwd', amount: 12345, giftUpOrderId: undefined }))).toContain('12,345 KWD');
  });

  it("un panier qui mêle les deux familles ne nomme pas d'app", () => {
    const text = textOf(sale('g1', { title: 'Carte Pianiste - 3 mois, Carte SOLO - 12 mois', quantity: 2, giftUpOrderId: undefined }));
    expect(text).toContain('*Carte Pianiste - 3 mois, Carte SOLO - 12 mois* · ');
    expect(text).not.toContain(' sur *');
  });

  it("un panier d'une seule famille nomme son app", () => {
    expect(textOf(sale('g1', { title: 'Carte SOLO - 12 mois, Carte GALAXY - 3 mois', quantity: 2 }))).toContain(' sur *GalaxyConvert*');
  });

  it('échappe le titre et la commande pour Slack', () => {
    expect(textOf(sale('g1', { title: 'Carte <Duo> & co', giftUpOrderId: 'A<B' }))).toContain('*Carte &lt;Duo&gt; &amp; co*');
    expect(textOf(sale('g1', { giftUpOrderId: 'A<B' }))).toContain('Commande Gift Up A&lt;B');
  });

  it('vente vue par le webhook Gift Up : le numéro lisible de la commande plutôt que son id', () => {
    expect(textOf(sale('g1', { giftUpOrderId: '715c47da-4b77-4fe2-4091-08df58508cdf', orderNumber: '10210' }))).toMatch(
      /\nCommande Gift Up 10210$/,
    );
  });

  it('nombre de cartes inconnu (webhook Gift Up) : annoncée comme une commande', () => {
    expect(textOf(sale('g1', { quantity: undefined, orderNumber: '10210' }))).toBe(
      '🎁 Commande de cartes cadeaux *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁\nCommande Gift Up 10210',
    );
  });

  it("numéro de commande hors forme : l'annonce reste, avec l'id de la commande", () => {
    const fact = parseGiftCardSold(sale('g1', { orderNumber: 10210 }));
    expect(fact?.payload.orderNumber).toBeUndefined();
    expect(fact && giftCardSoldText(fact)).toMatch(/\nCommande Gift Up QZ7K4M$/);
  });

  it('écarte un fait hors contrat', () => {
    expect(parseGiftCardSold(sale('g1', { amount: 0 }))).toBeNull();
    expect(parseGiftCardSold(sale('g1', { currency: 'EUR' }))).toBeNull();
    expect(parseGiftCardSold({ ...sale('g1'), type: 'payment.succeeded' })).toBeNull();
  });
});

function setup(facts: RawFact[]) {
  const store = new MemoryFeedStore(facts);
  store.checkpoint = new Date(NOW.getTime() - 600_000);
  const posted: (string | SlackMessage)[] = [];
  const alerts = { raise: vi.fn<FeedAlerts['raise']>(async () => {}), clear: vi.fn<FeedAlerts['clear']>() };
  const deps: FeedDeps = {
    store,
    post: async (message) => {
      posted.push(message);
      return { kind: 'sent' };
    },
    alerts,
    prefix: '[PREPROD] ',
    envTag: 'PREPROD',
    storeEvents: false,
    now: () => NOW,
    sleep: async () => {},
  };
  return { store, posted, alerts, tick: () => runFeedTick(deps, new AbortController().signal) };
}

describe('le fil et les cartes cadeaux', () => {
  it('poste une vente une seule fois, préfixée hors prod, même sans les store.event', async () => {
    const { store, posted, tick } = setup([sale('g1')]);
    await tick();
    await tick();
    expect(posted).toEqual(['[PREPROD] 🎁 Carte cadeau vendue *Carte Virtuose - 6 mois* sur *PianoGo* · 52,79 € 🎁\nCommande Gift Up QZ7K4M']);
    expect(store.posts.get('g1')).toEqual({ status: 'sent', type: 'giftcard.sold' });
  });

  it('écarte une vente rejouée trop tard', async () => {
    const { store, posted, tick } = setup([sale('g1', {}, new Date(NOW.getTime() - FEED_MAX_AGE_MS - 1))]);
    store.checkpoint = new Date(NOW.getTime() - FEED_MAX_AGE_MS - 600_000);
    await tick();
    expect(posted).toEqual([]);
    expect(store.posts.get('g1')).toEqual({ status: 'skipped', reason: 'stale', type: 'giftcard.sold' });
  });

  it('un fait hors contrat est écarté et alerte', async () => {
    const { store, posted, alerts, tick } = setup([sale('g1', { amount: -1 })]);
    await tick();
    expect(posted).toEqual([]);
    expect(store.posts.get('g1')).toEqual({ status: 'skipped', reason: 'invalid', type: 'giftcard.sold' });
    expect(alerts.raise).toHaveBeenCalledWith('feed:invalid', 'Fil : fait hors contrat, non annoncé', ['g1 (giftcard.sold)']);
  });
});
