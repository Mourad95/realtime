import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseStoreEvent, type StoreEventFact } from './store-event-fact';
import { storeEventMessage } from './store-event-message';

interface GoldenCase {
  name: string;
  envTag: 'PROD' | 'PREPROD';
  email: string | null;
  recordedAt: string;
  fact: { eventId: string; type: string; occurredAt: string; payload: Record<string, unknown> };
  expected: unknown;
}

const golden = JSON.parse(readFileSync(join(__dirname, '../../test/fixtures/store-event/golden.json'), 'utf8')) as {
  now: string;
  cases: GoldenCase[];
};
const NOW = new Date(golden.now);

/** Le document tel que le journal le rend : l'horodatage en `Date`, le reste comme `hub/api` l'écrit. */
const journalDocument = ({ fact, recordedAt }: GoldenCase) => ({
  _id: fact.eventId,
  type: fact.type,
  occurredAt: new Date(fact.occurredAt),
  recordedAt: new Date(recordedAt),
  payload: fact.payload,
});

function parsed(testCase: GoldenCase): StoreEventFact {
  const fact = parseStoreEvent(journalDocument(testCase));
  if (!fact) throw new Error(`fait hors contrat : ${testCase.name}`);
  return fact;
}

describe('storeEventMessage, format de notifyAppNews', () => {
  it('le fichier doré couvre les dix cas, dont un en préprod', () => {
    expect(golden.cases).toHaveLength(10);
    expect(golden.cases.some((c) => c.envTag === 'PREPROD')).toBe(true);
  });

  it.each(golden.cases.map((c) => [c.name, c] as const))('%s : Block Kit identique à hub/api', (_name, testCase) => {
    const message = storeEventMessage(parsed(testCase), { email: testCase.email, envTag: testCase.envTag, now: NOW });
    expect(message).toEqual(testCase.expected);
  });
});

describe('storeEventMessage, hors fichier doré', () => {
  const base = journalDocument(golden.cases[0] as GoldenCase);
  const fact = (payload: Record<string, unknown>) => {
    const parsedFact = parseStoreEvent({ ...base, payload: { ...(base.payload as object), ...payload } });
    if (!parsedFact) throw new Error('fait hors contrat');
    return parsedFact;
  };
  const header = (message: ReturnType<typeof storeEventMessage>) => JSON.stringify(message.attachments[0]);

  it('une notification orpheline le dit dans son en-tête', () => {
    const message = storeEventMessage(fact({ orphan: true, userId: undefined }), { email: null, envTag: 'PROD', now: NOW });
    expect(header(message)).toContain('🎉 [PROD] Nouveau client payant · Apple App Store · 🔗 sans compte rattaché');
    expect(header(message)).toContain('*🆔 HUB userId*\\n`—`');
    expect(header(storeEventMessage(fact({}), { email: 'a@b.fr', envTag: 'PROD', now: NOW }))).not.toContain('sans compte');
  });

  it('un kind hors catalogue s’affiche tel quel, en jaune, comme le repli de notifyAppNews', () => {
    const message = storeEventMessage(fact({ kind: 'NOUVEAU_TYPE' }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(message.text).toBe('ℹ️ [PROD] NOUVEAU_TYPE — a@b.fr');
    expect((message.attachments[0] as { color: string }).color).toBe('#f2c744');
  });

  it.each([
    ['UNINTENDED_PURCHASE', 'Achat non voulu'],
    ['FULFILLMENT_ISSUE', 'Achat non reçu ou inutilisable'],
    ['UNSATISFIED_WITH_PURCHASE', 'Client insatisfait'],
    ['LEGAL', 'Motif légal'],
    ['OTHER', 'Autre motif'],
    ['NEW_APPLE_REASON', 'NEW_APPLE_REASON'],
  ])('une demande de remboursement %s affiche le motif « %s »', (refundReason, label) => {
    const message = storeEventMessage(fact({ kind: 'REFUND_REQUESTED', refundReason }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(message.text).toBe('🙋 [PROD] Demande de remboursement — a@b.fr');
    expect(header(message)).toContain(`*🙋 Motif*\\n${label}`);
  });

  it('sans motif, la demande de remboursement n’a pas de champ Motif', () => {
    const message = storeEventMessage(fact({ kind: 'REFUND_REQUESTED' }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(message)).not.toContain('Motif');
  });

  it('sans adresse, le texte de repli le dit', () => {
    const message = storeEventMessage(fact({}), { email: null, envTag: 'PROD', now: NOW });
    expect(message.text).toBe('🎉 [PROD] Nouveau client payant — (no email)');
    expect(header(message)).toContain('*👤 Email*\\n—');
  });

  it('un fait sans les champs d’affichage (écrit avant leur ajout) se lit encore', () => {
    const old = parseStoreEvent({
      _id: 'store.event:google:m1',
      type: 'store.event',
      occurredAt: NOW,
      recordedAt: NOW,
      payload: { store: 'google', kind: 'DID_RENEW', externalEventId: 'm1', sandbox: false, b2b: false, lang: 'fr' },
    });
    expect(old).not.toBeNull();
    const message = storeEventMessage(old as StoreEventFact, { email: null, envTag: 'PROD', now: NOW });
    expect(header(message)).toContain('*🌍 Locale*\\nFR');
    expect(header(message)).toContain('*🆔 HUB userId*\\n`—`');
  });

  it('une liste Brevo sans identifiant n’ajoute aucune section', () => {
    const message = storeEventMessage(fact({ brevo: { toListName: 'x' } }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(message)).not.toContain('Brevo');
  });

  it('un abonnement du futur n’affiche pas d’ancienneté', () => {
    const message = storeEventMessage(fact({ subscribedAt: '2027-01-01T00:00:00Z' }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(message)).not.toContain('Abonné depuis');
  });

  it.each([
    ['2026-10-20T11:00:00Z', "moins d'1 jour"],
    ['2026-10-19T11:00:00Z', '1 jour'],
    ['2026-10-10T12:00:00Z', '10 jours'],
    ['2026-09-10T12:00:00Z', '1 mois'],
    ['2026-03-01T12:00:00Z', '7 mois'],
    ['2025-09-01T12:00:00Z', '1 an'],
    ['2022-09-01T12:00:00Z', '4 ans'],
  ])('ancienneté depuis %s : %s', (since, label) => {
    const message = storeEventMessage(fact({ subscribedAt: since }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(message)).toContain(`*📅 Abonné depuis*\\n${label}`);
  });

  it('une devise sans symbole garde son code ; un montant illisible s’affiche —', () => {
    const coded = storeEventMessage(fact({ currency: 'sek' }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(coded)).toContain('14,99 SEK');
    const bare = storeEventMessage(fact({ priceMillis: undefined }), { email: 'a@b.fr', envTag: 'PROD', now: NOW });
    expect(header(bare)).toContain('*💰 Montant*\\n—');
  });
});
