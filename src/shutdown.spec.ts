import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import path from 'node:path';
import { sign as signJwt } from 'jsonwebtoken';

/**
 * Verrouille le comportement d'arrêt propre, pas juste la présence de la
 * ligne `app.enableShutdownHooks()` (fix round 1, finding 1 critique).
 *
 * Démarre le vrai `buildApp()` compilé dans un process enfant réel (pas dans
 * le process vitest : `enableShutdownHooks()` re-délivre le signal au
 * process après ses hooks — dangereux à déclencher dans le process qui fait
 * tourner les tests). Envoie un vrai SIGTERM, puis vérifie deux choses
 * distinctes :
 *  1. le process sort proprement dans un délai borné (pas de hang) ;
 *  2. le hook de cycle de vie a réellement tourné avant la sortie (log
 *     `ShutdownLogger`, voir app.module.ts) — sans cette preuve, un simple
 *     "le process a fini par mourir" ne distingue pas un arrêt propre d'un
 *     SIGTERM par défaut de Node qui aurait tué le process brutalement même
 *     sans `enableShutdownHooks()`.
 *
 * ⚠️ Revue finale de branche (I3) : sans flux SSE OUVERT au moment du
 * SIGTERM, ce test ne verrouillait PAS `forceCloseConnections` — un flux
 * `@Sse()` qui ne complète jamais est précisément ce que cette option existe
 * pour couper de force. Sans connexion active, `app.close()` n'a rien à
 * attendre, avec ou sans l'option (mesuré par le relecteur : 3ms avec, 4ms
 * sans — indiscernable). On ouvre donc un vrai flux `/api/events` (cookie JWT
 * valide, jamais fermé côté client) AVANT le SIGTERM, pour que `app.close()`
 * ait réellement quelque chose à forcer.
 */
describe('graceful shutdown', () => {
  let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
  let openStreamAbort: AbortController | undefined;

  afterEach(() => {
    openStreamAbort?.abort();
    openStreamAbort = undefined;
    if (child && child.exitCode === null && !child.killed) {
      child.kill('SIGKILL');
    }
    child = undefined;
  });

  it('ferme proprement sur SIGTERM après enableShutdownHooks() + forceCloseConnections, MÊME avec un flux SSE ouvert', async () => {
    const port = 18391;
    const fixture = path.resolve(__dirname, '../test/fixtures/shutdown-server.cjs');
    // 'test-secret' : chaîne locale de test, sans lien avec un secret réel —
    // même convention que le reste de la suite (events.controller.*.spec.ts).
    const jwtSecret = 'test-secret';

    child = spawn(process.execPath, [fixture], {
      env: {
        ...process.env,
        PORT: String(port),
        REDIS_HOST: '',
        JWT_SECRET: jwtSecret,
        // Rien n'écoute sur ce port : SnapshotClient échoue vite (connexion
        // refusée) et dégrade sur {conversions: []} — pas de hub/api requis
        // pour ce test, même convention que events.controller.e2e.spec.ts.
        SAILS_INTERNAL_URL: 'http://127.0.0.1:1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    await waitForHealth(port, 5000);

    // Flux SSE réellement ouvert, cookie d'auth valide, jamais consommé
    // jusqu'à sa fin (il ne se termine jamais côté serveur : heartbeat$ ne
    // complète pas) — c'est la connexion active que forceCloseConnections
    // doit couper de force pour permettre un arrêt propre.
    openStreamAbort = new AbortController();
    const token = signJwt({ userId: 'shutdown-test-user' }, jwtSecret, { algorithm: 'HS256' });
    const streamRes = await fetch(`http://127.0.0.1:${port}/api/events`, {
      headers: { cookie: `token=${token}` },
      signal: openStreamAbort.signal,
    });
    expect(streamRes.status).toBe(200);
    // Confirme que le flux transporte bien des octets (pas juste un 200 vide)
    // avant de le laisser ouvert sans jamais le lire jusqu'au bout.
    const reader = streamRes.body!.getReader();
    const { value } = await reader.read();
    expect(value).toBeDefined();

    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(
            new Error(`Process toujours vivant 4000ms après SIGTERM — hang. stdout:\n${stdout}\nstderr:\n${stderr}`),
          );
        }, 4000);

        child!.once('exit', (exitCode, exitSignal) => {
          clearTimeout(timeout);
          resolve({ code: exitCode, signal: exitSignal });
        });

        child!.kill('SIGTERM');
      },
    );

    // NestJS ne fait pas process.exit(0) par défaut (useProcessExit: false) :
    // après ses hooks, il re-délivre le même signal au process pour laisser
    // la disposition par défaut de l'OS agir — Node rapporte alors
    // `code: null, signal: 'SIGTERM'` sur l'event 'exit', pas `code: 0`.
    expect(signal).toBe('SIGTERM');
    expect(code).toBeNull();
    // La preuve qui compte : le hook a bien tourné AVANT que le process ne
    // sorte (capturé dans stdout avant la résolution de la promesse
    // ci-dessus) — pas seulement "le process a fini par mourir".
    expect(stdout).toContain('Shutdown hook fired (signal=SIGTERM)');
  }, 10000);
});

async function waitForHealth(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.status === 200) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`/health injoignable après ${timeoutMs}ms: ${String(lastError)}`);
}
