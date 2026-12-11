import { describe, expect, it } from 'vitest';
import type { FetchLike } from './anthropic';
import { guideOf, identityClient, speakerOf, UNKNOWN_GUIDE, type Identity } from './identity';

const user = { userId: 'u1', plan: 'galaxy', support: false, renewsAt: '2026-11-18T09:30:00.000Z' };

function fake(response: Response | Error) {
  const sent: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    sent.push({ url, init });
    if (response instanceof Error) throw response;
    return response;
  };
  return { sent, identify: identityClient('http://hub/api', fetchImpl) };
}

describe('identityClient', () => {
  it('le statut on_hold est lu ; un statut inconnu devient absent', async () => {
    const hold = fake(Response.json({ ...user, guide: { account: { ...account, status: 'on_hold', pauseEligible: false }, credits, lastConversion: null } }));
    const held = await hold.identify('c', { for: 'guide' });
    expect(held.kind === 'user' && guideOf(held.identity).account).toMatchObject({ status: 'on_hold' });
    const odd = fake(Response.json({ ...user, guide: { account: { ...account, status: 'weird' }, credits, lastConversion: null } }));
    const read = await odd.identify('c', { for: 'guide' });
    expect(read.kind === 'user' && guideOf(read.identity).account).toMatchObject({ status: null });
  });

  it('relaie le cookie au HUB et rend l’identité', async () => {
    const { sent, identify } = fake(Response.json(user));
    expect(await identify('session=abc')).toEqual({ kind: 'user', identity: user });
    expect(sent[0]!.url).toBe('http://hub/api/v1/assistant/identity');
    expect(sent[0]!.init.headers).toEqual({ cookie: 'session=abc', accept: 'application/json' });
    expect(sent[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('les quatre plans du quota ; sans recharge, renewsAt nul', async () => {
    for (const plan of ['free', 'solo', 'galaxy', 'universe']) {
      const identity = { ...user, plan, renewsAt: null };
      expect(await fake(Response.json(identity)).identify('c')).toEqual({ kind: 'user', identity });
    }
  });

  it('l’adresse du compte, rendue par le HUB depuis le 2026-11-12 ; hors format, elle devient nulle sans bloquer', async () => {
    const atLimit = `${'a'.repeat(242)}@example.com`;
    // Toutes acceptées par le `isEmail` du HUB (validator 13.15.35, relevé du 2026-11-12), invisibles compris : le fil les montre.
    const valid = ['ada@example.com', 'ada+tag@example.com', "o'brien@example.co.uk", 'ADA@EXAMPLE.COM', 'jean/dupont@example.com', 'müller@exemple.fr', 'ada@exemple.xn--p1ai', 'ada\u200c@example.com', 'ada\u202e@example.com', '\u3164@example.com', atLimit];
    expect(atLimit).toHaveLength(254);
    for (const email of valid) {
      expect(await fake(Response.json({ ...user, email })).identify('c')).toEqual({ kind: 'user', identity: { ...user, email } });
    }
    expect(await fake(Response.json({ ...user, email: null })).identify('c')).toEqual({ kind: 'user', identity: { ...user, email: null } });
    const invalid = [42, 'pas une adresse', 'ada @example.com', 'a@b@example.com', `a${atLimit}`, 'ada\u0000@example.com', 'foo@bar', 'x@.', '@example.com', 'ada@'];
    for (const email of invalid) {
      expect(await fake(Response.json({ ...user, email })).identify('c')).toEqual({ kind: 'user', identity: { ...user, email: null } });
    }
  });

  it('speakerOf : l’identifiant, et l’adresse seulement si le HUB en a rendu une', () => {
    const identity = user as Identity;
    expect(speakerOf({ ...identity, email: 'ada@example.com' })).toEqual({ userId: 'u1', email: 'ada@example.com' });
    for (const email of [undefined, null, '']) expect(speakerOf({ ...identity, email })).toEqual({ userId: 'u1' });
  });

  it('sans cookie, ou cookie refusé (401) : anonyme, sans appel inutile', async () => {
    const none = fake(Response.json(user));
    expect(await none.identify(undefined)).toEqual({ kind: 'anonymous' });
    expect(none.sent).toHaveLength(0);
    expect(await fake(new Response('', { status: 401 })).identify('c')).toEqual({ kind: 'anonymous' });
  });

  it('403 : jamais rendu par hub/api sur cette route, donc un intermédiaire : indisponible', async () => {
    expect(await fake(new Response('', { status: 403 })).identify('c')).toEqual({ kind: 'unavailable', detail: 'HTTP 403' });
  });

  it('HUB en panne, injoignable ou réponse hors contrat : indisponible', async () => {
    expect(await fake(new Response('', { status: 500 })).identify('c')).toEqual({ kind: 'unavailable', detail: 'HTTP 500' });
    expect(await fake(Object.assign(new Error('x'), { name: 'TimeoutError' })).identify('c')).toEqual({ kind: 'unavailable', detail: 'TimeoutError' });
    expect(await fake(Response.json({ ...user, plan: 'gold' })).identify('c')).toEqual({ kind: 'unavailable', detail: 'réponse illisible' });
    expect(await fake(Response.json({ ...user, renewsAt: 'demain' })).identify('c')).toEqual({ kind: 'unavailable', detail: 'réponse illisible' });
    expect(await fake(Response.json({ userId: 'u1', plan: 'free', support: false })).identify('c')).toEqual({ kind: 'unavailable', detail: 'réponse illisible' });
    expect(await fake(new Response('pas du json')).identify('c')).toEqual({ kind: 'unavailable', detail: 'réponse illisible' });
  });
});

const account = { plan: 'galaxy', status: 'active', interval: 'month', billedBy: 'stripe', soloApp: null, cancelScheduled: false, periodEnd: '2026-12-01T00:00:00.000Z', pauseEligible: true };
const credits = { wallet: 12, here: 1, refusal: null };
const lastConversion = { id: 'c1', app: 'pianoconvert', status: 'done', createdAt: '2026-11-17T10:00:00.000Z', requestedMode: 'solo', probe: { verdict: 'band', appliedMode: 'extraction', modeChanged: true, arrangement: false }, stopped: false, notes: 120 };

describe('identityClient : bloc du guide', () => {
  it('demande for=guide et l’app, et lit le bloc', async () => {
    const { sent, identify } = fake(Response.json({ ...user, guide: { account, credits, lastConversion } }));
    const result = await identify('c', { for: 'guide', app: 'pianoconvert' });
    expect(sent[0]!.url).toBe('http://hub/api/v1/assistant/identity?for=guide&app=pianoconvert');
    expect(result).toEqual({ kind: 'user', identity: { ...user, guide: { account, credits, lastConversion, promotion: 'unknown' } } });
  });

  it('sans option, pas de paramètre ; sans app, for seul', async () => {
    const plain = fake(Response.json(user));
    await plain.identify('c');
    expect(plain.sent[0]!.url).toBe('http://hub/api/v1/assistant/identity');
    const noApp = fake(Response.json(user));
    await noApp.identify('c', { for: 'guide' });
    expect(noApp.sent[0]!.url).toBe('http://hub/api/v1/assistant/identity?for=guide');
  });

  it('une app mal formée n’entre pas dans l’URL', async () => {
    const { sent, identify } = fake(Response.json(user));
    await identify('c', { for: 'guide', app: 'a&b=c' });
    expect(sent[0]!.url).toBe('http://hub/api/v1/assistant/identity?for=guide');
  });

  it('un morceau illisible devient unknown sans bloquer le tour', async () => {
    const { identify } = fake(Response.json({ ...user, guide: { account: { plan: 'platinum' }, credits, lastConversion: 'x' } }));
    const result = await identify('c', { for: 'guide' });
    expect(result.kind === 'user' && guideOf(result.identity)).toEqual({ account: 'unknown', credits, lastConversion: 'unknown', promotion: 'unknown' });
  });

  it('bloc absent ou invalide : tout unknown, l’identité reste valide', async () => {
    for (const guide of [undefined, null, 42, 'x']) {
      const result = await fake(Response.json({ ...user, guide })).identify('c', { for: 'guide' });
      expect(result.kind).toBe('user');
      expect(result.kind === 'user' && guideOf(result.identity)).toEqual(UNKNOWN_GUIDE);
    }
  });

  it('une date vide ou un portefeuille négatif ne rendent pas leur bloc unknown', async () => {
    const odd = { guide: { account, credits: { ...credits, wallet: -3, here: -1 }, lastConversion: { ...lastConversion, createdAt: '' } } };
    const result = await fake(Response.json({ ...user, ...odd })).identify('c', { for: 'guide' });
    const block = result.kind === 'user' ? guideOf(result.identity) : undefined;
    expect(block?.credits).toEqual({ ...credits, wallet: -3, here: -1 });
    expect(block?.lastConversion).toEqual({ ...lastConversion, createdAt: '' });
  });

  it('une conversion nulle reste nulle (aucune conversion), distincte de unknown', async () => {
    const result = await fake(Response.json({ ...user, guide: { account, credits, lastConversion: null } })).identify('c', { for: 'guide' });
    expect(result.kind === 'user' && guideOf(result.identity).lastConversion).toBeNull();
  });

  it('promotion : remise avec code et plans, carte cadeau, aucune ; un code hors forme devient unknown', async () => {
    const promotionOf = async (promotion: unknown) => {
      const result = await fake(Response.json({ ...user, guide: { account, credits, lastConversion: null, promotion } })).identify('c', { for: 'guide' });
      return result.kind === 'user' ? guideOf(result.identity) : undefined;
    };
    const discount = { kind: 'discount', code: 'BLACKFRIDAY26', plans: ['solo', 'galaxy'] };
    expect((await promotionOf(discount))?.promotion).toEqual(discount);
    expect((await promotionOf({ kind: 'gift' }))?.promotion).toEqual({ kind: 'gift' });
    expect((await promotionOf(null))?.promotion).toBeNull();
    for (const bad of [{ kind: 'discount', code: 'BLACK FRIDAY', plans: [] }, { kind: 'discount', code: 'X', plans: ['Solo!'] }, { kind: 'news' }, 'x']) {
      const block = await promotionOf(bad);
      expect(block?.promotion).toBe('unknown');
      expect(block?.credits).toEqual(credits);
    }
  });
});
