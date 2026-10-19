import { readFileSync } from 'node:fs';

// Design TLS Redis du 2026-10-02, § 3 : AC obligatoire, sans repli en clair ;
// ioredis transmet `host` à tls.connect, qui vérifie le nom ou l'IP.
export function redisTlsOptions(env: NodeJS.ProcessEnv = process.env): { tls?: { ca: Buffer } } {
  if (env.REDIS_TLS !== 'true') return {};
  const caFile = env.REDIS_TLS_CA_FILE;
  if (!caFile) {
    throw new Error('REDIS_TLS=true exige REDIS_TLS_CA_FILE (aucun repli en clair)');
  }
  return { tls: { ca: readFileSync(caFile) } };
}
