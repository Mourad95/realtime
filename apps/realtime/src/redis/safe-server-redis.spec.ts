import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { SafeServerRedis } from './safe-server-redis';

const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: Array<EventEmitter & { options: Record<string, unknown> }> } = require('../../test/fixtures/fake-ioredis.cjs');
const proto = (require('ioredis') as { prototype: { subscribe: (...a: string[]) => Promise<unknown> } }).prototype;
const NOPERM = () => Promise.reject(new Error('NOPERM this user has no permissions to run the subscribe command'));
const CLOSED = () => Promise.reject(new Error('Connection is closed.'));
const RETRY_MS = 1_000;
const VIDEO = 'video_export.progress';

async function start(server: SafeServerRedis): Promise<void> {
  server.addHandler(VIDEO, async () => undefined, true);
  server.addHandler('conversion.step', async () => undefined, true);
  await new Promise<void>((resolve) => server.listen(() => resolve()));
  await vi.advanceTimersByTimeAsync(0);
}

function makeServer(onRefusedChange?: (c: string[]) => void) {
  const server = new SafeServerRedis({ host: '127.0.0.1', port: 6379 }, { onRefusedChange, retryMs: RETRY_MS });
  const errors = vi.spyOn(server['safeLogger'], 'error').mockImplementation(() => undefined);
  vi.spyOn(server['safeLogger'], 'debug').mockImplementation(() => undefined);
  vi.spyOn(server['safeLogger'], 'log').mockImplementation(() => undefined);
  return { server, errors };
}

const callsFor = (spy: { mock: { calls: unknown[][] } }, channel: string) => spy.mock.calls.filter(([c]) => c === channel).length;

// Nest 11.2.7 (ServerRedis.bindEvents) et la resouscription d'ioredis 6 lancent
// `subscribe` sans catch ; un NOPERM (ACL sans le canal) tuerait Node 26.
describe('SafeServerRedis', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => {
    vi.useRealTimers();
    FakeIoRedis.instances = [];
    vi.restoreAllMocks();
  });

  it('un SUBSCRIBE refusé (NOPERM) est journalisé et signalé, pas rejeté sans gestionnaire', async () => {
    vi.spyOn(proto, 'subscribe').mockImplementation((channel) => (channel === VIDEO ? NOPERM() : Promise.resolve(1)));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const refusedChanges: string[][] = [];
    const { server, errors } = makeServer((c) => refusedChanges.push(c));
    try {
      await start(server);
      expect(unhandled).toEqual([]);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining(VIDEO));
      expect(refusedChanges).toEqual([[VIDEO]]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await server.close();
    }
  });

  it("un canal refusé est retenté jusqu'au succès, journalisé une seule fois, puis retiré des refus", async () => {
    let allowed = false;
    const subscribe = vi.spyOn(proto, 'subscribe').mockImplementation((channel) =>
      channel === VIDEO && !allowed ? NOPERM() : Promise.resolve(1),
    );
    const refusedChanges: string[][] = [];
    const { server, errors } = makeServer((c) => refusedChanges.push(c));
    try {
      await start(server);
      await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
      expect(callsFor(subscribe, VIDEO)).toBe(3);
      expect(errors).toHaveBeenCalledTimes(1);
      allowed = true; // ACL corrigée
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      expect(refusedChanges).toEqual([[VIDEO], []]);
      await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
      expect(callsFor(subscribe, VIDEO)).toBe(4);
    } finally {
      await server.close();
    }
  });

  it('une erreur de connexion est retentée sans être comptée comme un refus d’ACL', async () => {
    let closed = true;
    vi.spyOn(proto, 'subscribe').mockImplementation((channel) => (channel === VIDEO && closed ? CLOSED() : Promise.resolve(1)));
    const refusedChanges: string[][] = [];
    const { server } = makeServer((c) => refusedChanges.push(c));
    try {
      await start(server);
      closed = false;
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      expect(refusedChanges).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('après une reconnexion (ready), chaque canal est resouscrit seul et un NOPERM est absorbé', async () => {
    let denied = false;
    const subscribe = vi.spyOn(proto, 'subscribe').mockImplementation((channel) => (channel === VIDEO && denied ? NOPERM() : Promise.resolve(1)));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const refusedChanges: string[][] = [];
    const { server } = makeServer((c) => refusedChanges.push(c));
    try {
      await start(server);
      const [sub] = FakeIoRedis.instances;
      expect(sub.options.autoResubscribe).toBe(false);
      denied = true; // ACL rétrécie pendant la coupure
      sub.emit('ready');
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
      expect(callsFor(subscribe, 'conversion.step')).toBe(2);
      expect(subscribe.mock.calls.every((args) => args.length === 1)).toBe(true);
      expect(refusedChanges).toEqual([[VIDEO]]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await server.close();
    }
  });

  it('close() ou la fin de connexion (end) arrêtent les tentatives', async () => {
    const subscribe = vi.spyOn(proto, 'subscribe').mockImplementation(NOPERM);
    const { server } = makeServer();
    await start(server);
    FakeIoRedis.instances[0].emit('end');
    const calls = subscribe.mock.calls.length;
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(subscribe.mock.calls.length).toBe(calls);
    await server.close();
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(subscribe.mock.calls.length).toBe(calls);
  });

  it('seul le client sub souscrit', async () => {
    const subscribe = vi.spyOn(proto, 'subscribe');
    const { server } = makeServer();
    try {
      await start(server);
      const [sub] = FakeIoRedis.instances;
      expect(subscribe).toHaveBeenCalled();
      expect(subscribe.mock.contexts.every((ctx) => ctx === sub)).toBe(true);
    } finally {
      await server.close();
    }
  });
});
