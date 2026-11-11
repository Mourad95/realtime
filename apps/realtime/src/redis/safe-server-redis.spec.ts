import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { SafeServerRedis } from './safe-server-redis';

const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: Array<Record<string, unknown>> } = require('../../test/fixtures/fake-ioredis.cjs');

// Nest 11.2.7 (ServerRedis.bindEvents) lance `subClient.subscribe(canal)` sans
// await ni catch ; ioredis 6 rejette la promesse sur NOPERM (ACL sans le canal).
// Node 26 tue alors le processus : c'est ce que ce test verrouille.
describe('SafeServerRedis', () => {
  afterEach(() => {
    FakeIoRedis.instances = [];
    vi.restoreAllMocks();
  });

  it("un SUBSCRIBE refusé (NOPERM) est journalisé, pas rejeté sans gestionnaire", async () => {
    // Le double ioredis refuse le canal comme le ferait l'ACL.
    const proto = (require('ioredis') as { prototype: { subscribe: (...a: unknown[]) => Promise<unknown> } }).prototype;
    vi.spyOn(proto, 'subscribe').mockImplementation(() =>
      Promise.reject(new Error('NOPERM this user has no permissions to run the subscribe command')),
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 });
      const errors = vi.spyOn(server['safeLogger'], 'error').mockImplementation(() => undefined);
      server.addHandler('video_export.progress', async () => undefined, true);
      await new Promise<void>((resolve) => server.listen(() => resolve()));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('video_export.progress'));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
