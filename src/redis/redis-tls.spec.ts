import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { redisTlsOptions } from './redis-tls';

const dir = mkdtempSync(join(tmpdir(), 'redis-tls-'));
const caFile = join(dir, 'ca.pem');
writeFileSync(caFile, 'fixture-ca');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('redisTlsOptions', () => {
  it.each([undefined, '', 'false', 'TRUE'])('ne change rien si REDIS_TLS vaut %j', (value) => {
    expect(redisTlsOptions({ REDIS_TLS: value, REDIS_TLS_CA_FILE: caFile })).toEqual({});
  });
  it("lit l'AC et ne désactive jamais la vérification", () => {
    const { tls } = redisTlsOptions({ REDIS_TLS: 'true', REDIS_TLS_CA_FILE: caFile });
    expect(tls?.ca.toString()).toBe('fixture-ca');
    expect(Object.keys(tls ?? {})).toEqual(['ca']);
  });
  it("refuse REDIS_TLS=true sans fichier d'AC", () => {
    expect(() => redisTlsOptions({ REDIS_TLS: 'true' })).toThrow('REDIS_TLS_CA_FILE');
  });
  it("refuse un fichier d'AC absent", () => {
    expect(() => redisTlsOptions({ REDIS_TLS: 'true', REDIS_TLS_CA_FILE: join(dir, 'x.pem') })).toThrow(/ENOENT/);
  });
});
