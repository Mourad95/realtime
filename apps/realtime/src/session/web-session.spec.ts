import { describe, it, expect } from 'vitest';
import { WEB_SESSION_MAX_AGE_MS, SessionClaims, parseCutoff } from './web-session';
import { MarkerReader, WebSessionGate } from './web-session-gate';

const NOW = Date.UTC(2026, 10, 13, 12, 0, 0);
const AUTH_AT = NOW - 3_600_000;

function readerOf(values: Record<string, string>): MarkerReader & { keys: string[]; closed: boolean } {
  const reader = {
    keys: [] as string[],
    closed: false,
    get(key: string) {
      reader.keys.push(key);
      return Promise.resolve(values[key] ?? null);
    },
    disconnect() {
      reader.closed = true;
    },
  };
  return reader;
}

function gateWith(values: Record<string, string> = {}) {
  const gate = new WebSessionGate();
  const reader = readerOf(values);
  gate.attach(reader);
  return { gate, reader };
}

const web = (claims: Partial<SessionClaims> = {}): SessionClaims => ({ userId: 'u1', authAt: AUTH_AT, sid: 's1', ...claims });

describe('WebSessionGate — règles de hub/api sur la session web', () => {
  it('accepte une session ouverte, ni révoquée ni coupée', async () => {
    const { gate, reader } = gateWith();

    await expect(gate.judge(web(), NOW)).resolves.toBe('valid');
    expect(reader.keys.sort()).toEqual(['web-session:revoked:s1', 'web-session:valid-after:u1']);
  });

  it('refuse une session révoquée', async () => {
    const { gate } = gateWith({ 'web-session:revoked:s1': '1' });

    await expect(gate.judge(web(), NOW)).resolves.toBe('revoked');
  });

  it.each([
    ['au plafond pile', web({ authAt: NOW - WEB_SESSION_MAX_AGE_MS })],
    ['au-delà du plafond', web({ authAt: NOW - WEB_SESSION_MAX_AGE_MS - 1 })],
    ['sans authAt, iat trop ancien', web({ authAt: undefined, iat: (NOW - WEB_SESSION_MAX_AGE_MS) / 1000 })],
    ['sans aucune date', web({ authAt: undefined })],
  ])('refuse un jeton web %s, sans lire Redis', async (_label, claims) => {
    const { gate, reader } = gateWith();

    await expect(gate.judge(claims, NOW)).resolves.toBe('expired');
    expect(reader.keys).toEqual([]);
  });

  it.each([
    ['vide', ''],
    ['non textuel', 42],
  ])('refuse un sid %s', async (_label, sid) => {
    const { gate } = gateWith();

    await expect(gate.judge(web({ sid }), NOW)).resolves.toBe('revoked');
  });

  it("accepte un jeton web d'avant les sessions en base (sans sid) sous le plafond", async () => {
    const { gate, reader } = gateWith();

    await expect(gate.judge(web({ sid: undefined, authAt: undefined, iat: AUTH_AT / 1000 }), NOW)).resolves.toBe('valid');
    expect(reader.keys).toEqual(['web-session:valid-after:u1']);
  });

  it.each([
    ['authentifié avant la coupure', AUTH_AT + 1, 'revoked'],
    ['authentifié à la coupure pile', AUTH_AT, 'revoked'],
    ['authentifié après la coupure (reconnexion)', AUTH_AT - 1, 'valid'],
  ])('coupure du compte : jeton %s', async (_label, cutoff, verdict) => {
    const { gate } = gateWith({ 'web-session:valid-after:u1': String(cutoff) });

    await expect(gate.judge(web(), NOW)).resolves.toBe(verdict);
  });

  it("coupure : un jeton sans authAt se juge sur iat à la seconde, sans date il est coupé", async () => {
    const { gate } = gateWith({ 'web-session:valid-after:u1': String(AUTH_AT) });
    const support = { userId: 'u1', aud: 'impersonation' };

    await expect(gate.judge({ ...support, iat: AUTH_AT / 1000 }, NOW)).resolves.toBe('revoked');
    await expect(gate.judge({ ...support, iat: AUTH_AT / 1000 + 1 }, NOW)).resolves.toBe('valid');
    await expect(gate.judge(support, NOW)).resolves.toBe('revoked');
  });

  it("jeton support (aud) : ni plafond ni sid, seulement la coupure", async () => {
    const { gate, reader } = gateWith({ 'web-session:revoked:s1': '1' });
    const support = { userId: 'u1', aud: 'impersonation', sid: 's1', authAt: NOW - 2 * WEB_SESSION_MAX_AGE_MS };

    await expect(gate.judge(support, NOW)).resolves.toBe('valid');
    expect(reader.keys).toEqual(['web-session:valid-after:u1']);
  });

  it('remonte une lecture Redis en échec : la session n’est pas jugée', async () => {
    const gate = new WebSessionGate();
    gate.attach({ get: () => Promise.reject(new Error('Connection is closed.')), disconnect: () => undefined });

    await expect(gate.judge(web(), NOW)).rejects.toThrow('Connection is closed.');
  });

  it('sans lecteur, applique le plafond seul', async () => {
    const gate = new WebSessionGate();

    await expect(gate.judge(web(), NOW)).resolves.toBe('valid');
    await expect(gate.judge(web({ authAt: NOW - WEB_SESSION_MAX_AGE_MS }), NOW)).resolves.toBe('expired');
  });

  it("ferme le lecteur à l'arrêt", () => {
    const { gate, reader } = gateWith();

    gate.onApplicationShutdown();
    gate.onApplicationShutdown();

    expect(reader.closed).toBe(true);
  });
});

describe('parseCutoff', () => {
  it.each([
    [null, null],
    ['1763035200000', 1763035200000],
    ['"pas un nombre"', null],
    ['0', null],
  ])('%j → %j', (raw, expected) => {
    expect(parseCutoff(raw)).toBe(expected);
  });
});
