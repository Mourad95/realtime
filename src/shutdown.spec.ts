import { describe, it, expect, afterEach } from 'vitest';
import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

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
 */
describe('graceful shutdown', () => {
  let child: ChildProcessWithoutNullStreams | undefined;

  afterEach(() => {
    if (child && child.exitCode === null && !child.killed) {
      child.kill('SIGKILL');
    }
    child = undefined;
  });

  it('ferme proprement sur SIGTERM après enableShutdownHooks() + forceCloseConnections', async () => {
    const port = 18391;
    const fixture = path.resolve(__dirname, '../test/fixtures/shutdown-server.cjs');

    child = spawn(process.execPath, [fixture], {
      // JWT_SECRET : buildApp() l'exige depuis le fix round 1 — chaîne
      // locale de test, sans lien avec un secret réel.
      env: { ...process.env, PORT: String(port), REDIS_HOST: '', JWT_SECRET: 'test-secret' },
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
