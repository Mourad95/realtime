import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { SafeServerRedis } from './safe-server-redis';

const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: Array<Record<string, unknown>> } = require('../../test/fixtures/fake-ioredis.cjs');
const proto = (require('ioredis') as { prototype: { subscribe: (...a: string[]) => Promise<unknown> } }).prototype;
const NOPERM = () => Promise.reject(new Error('NOPERM this user has no permissions to run the subscribe command'));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function start(server: SafeServerRedis): Promise<void> {
  server.addHandler('video_export.progress', async () => undefined, true);
  server.addHandler('conversion.step', async () => undefined, true);
  await new Promise<void>((resolve) => server.listen(() => resolve()));
}

// Nest 11.2.7 (ServerRedis.bindEvents) lance `subClient.subscribe(canal)` sans
// await ni catch ; ioredis 6 rejette la promesse sur NOPERM (ACL sans le canal).
// Node 26 tue alors le processus, et ioredis ne resouscrit jamais un canal refusé.
describe('SafeServerRedis', () => {
  afterEach(() => {
    FakeIoRedis.instances = [];
    vi.restoreAllMocks();
  });

  it('un SUBSCRIBE refusé (NOPERM) est journalisé et signalé, pas rejeté sans gestionnaire', async () => {
    vi.spyOn(proto, 'subscribe').mockImplementation((channel) => (channel === 'video_export.progress' ? NOPERM() : Promise.resolve(1)));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const refusedChanges: string[][] = [];
    const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 }, { onRefusedChange: (c) => refusedChanges.push(c) });
    try {
      const errors = vi.spyOn(server['safeLogger'], 'error').mockImplementation(() => undefined);
      await start(server);
      await tick();
      expect(unhandled).toEqual([]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('video_export.progress'));
      expect(refusedChanges).toEqual([['video_export.progress']]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await server.close();
    }
  });

  it("un canal refusé est retenté jusqu'au succès, puis retiré des refus", async () => {
    let allowed = false;
    const subscribe = vi.spyOn(proto, 'subscribe').mockImplementation((channel) =>
      channel === 'video_export.progress' && !allowed ? NOPERM() : Promise.resolve(1),
    );
    const refusedChanges: string[][] = [];
    const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 }, { onRefusedChange: (c) => refusedChanges.push(c), retryMs: 10 });
    vi.spyOn(server['safeLogger'], 'error').mockImplementation(() => undefined);
    try {
      await start(server);
      await tick(35);
      allowed = true; // ACL corrigée
      await tick(30);
      expect(refusedChanges).toEqual([['video_export.progress'], []]);
      const tries = subscribe.mock.calls.filter(([c]) => c === 'video_export.progress').length;
      expect(tries).toBeGreaterThanOrEqual(3);
      // Plus aucune tentative une fois souscrit.
      await tick(30);
      expect(subscribe.mock.calls.filter(([c]) => c === 'video_export.progress').length).toBe(tries);
    } finally {
      await server.close();
    }
  });

  it('close() arrête les nouvelles tentatives', async () => {
    const subscribe = vi.spyOn(proto, 'subscribe').mockImplementation(NOPERM);
    const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 }, { retryMs: 10 });
    vi.spyOn(server['safeLogger'], 'error').mockImplementation(() => undefined);
    await start(server);
    await tick();
    await server.close();
    const calls = subscribe.mock.calls.length;
    await tick(40);
    expect(subscribe.mock.calls.length).toBe(calls);
  });

  it('seul le client sub souscrit : le client pub reste intact', async () => {
    const subscribe = vi.spyOn(proto, 'subscribe');
    const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 });
    try {
      await start(server);
      await tick();
      const [sub, pub] = FakeIoRedis.instances;
      expect(subscribe.mock.contexts.every((ctx) => ctx === sub)).toBe(true);
      expect(Object.hasOwn(pub, 'subscribe')).toBe(false);
    } finally {
      await server.close();
    }
  });
});
