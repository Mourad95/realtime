import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'node:module';
import { Logger } from '@nestjs/common';
import { createMarkerReader, MARKER_TIMEOUT_MS } from './marker-reader';

interface FakeClient {
  options: Record<string, unknown>;
  values: Map<string, string>;
  emit: (event: string, ...args: unknown[]) => boolean;
  on: (event: string, listener: () => void) => void;
}
const require = createRequire(import.meta.url);
const FakeIoRedis: { instances: FakeClient[] } = require('../../test/fixtures/fake-ioredis.cjs');

beforeEach(() => {
  FakeIoRedis.instances = [];
});

describe('createMarkerReader', () => {
  it('se connecte comme le transport, sans file hors ligne ni attente longue', () => {
    createMarkerReader({ host: 'redis', port: 6380, username: 'realtime', password: 'test-password' }, 5_000);

    const { options } = FakeIoRedis.instances[0];
    expect(options).toMatchObject({
      host: 'redis',
      port: 6380,
      username: 'realtime',
      password: 'test-password',
      commandTimeout: MARKER_TIMEOUT_MS,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    expect((options.retryStrategy as () => number)()).toBe(5_000);
  });

  it('lit une clé', async () => {
    const reader = createMarkerReader({}, 5_000);
    FakeIoRedis.instances[0].values.set('web-session:revoked:s1', '1');

    await expect(reader.get('web-session:revoked:s1')).resolves.toBe('1');
    await expect(reader.get('web-session:revoked:s2')).resolves.toBeNull();
  });

  it('journalise une coupure une fois, puis de nouveau après un retour', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    createMarkerReader({}, 5_000);
    const client = FakeIoRedis.instances[0];

    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('error', new Error('connect ECONNREFUSED'));
    client.emit('ready');
    client.emit('error', new Error('read ECONNRESET'));

    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('se ferme', () => {
    const reader = createMarkerReader({}, 5_000);
    const ended = vi.fn<() => void>();
    FakeIoRedis.instances[0].on('end', ended);

    reader.disconnect();

    expect(ended).toHaveBeenCalledOnce();
  });
});
