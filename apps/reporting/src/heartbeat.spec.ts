import { mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_HEARTBEAT_FILE,
  HEARTBEAT_MAX_AGE_MS,
  checkHeartbeat,
  heartbeatAgeMs,
  heartbeatPath,
  touchHeartbeat,
} from './heartbeat';

describe('heartbeat', () => {
  let dir: string;
  let file: string;
  const log = { warn: vi.fn<(message: string) => void>() };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'heartbeat-'));
    file = join(dir, 'beat');
    log.warn.mockClear();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('lit le chemin dans HEARTBEAT_FILE, sinon sous /tmp', () => {
    expect(heartbeatPath({ HEARTBEAT_FILE: '/run/beat' })).toBe('/run/beat');
    expect(heartbeatPath({ HEARTBEAT_FILE: '' })).toBe(DEFAULT_HEARTBEAT_FILE);
    expect(heartbeatPath({})).toBe(DEFAULT_HEARTBEAT_FILE);
  });

  it('un battement frais est sain', async () => {
    await touchHeartbeat(file, log);
    expect(await checkHeartbeat(file)).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('sans battement, le conteneur est malsain', async () => {
    expect(await heartbeatAgeMs(file)).toBeNull();
    expect(await checkHeartbeat(file)).toBe(1);
  });

  it('un battement plus vieux que le seuil est malsain, au seuil il est sain', async () => {
    await touchHeartbeat(file, log);
    const mtimeMs = (await stat(file)).mtimeMs;
    expect(await checkHeartbeat(file, HEARTBEAT_MAX_AGE_MS, mtimeMs + HEARTBEAT_MAX_AGE_MS)).toBe(0);
    expect(await checkHeartbeat(file, HEARTBEAT_MAX_AGE_MS, mtimeMs + HEARTBEAT_MAX_AGE_MS + 1)).toBe(1);
  });

  it('un fichier daté du passé est malsain, un nouveau battement le rétablit', async () => {
    await touchHeartbeat(file, log);
    const old = new Date(Date.now() - 2 * HEARTBEAT_MAX_AGE_MS);
    await utimes(file, old, old);
    expect(await checkHeartbeat(file)).toBe(1);
    await touchHeartbeat(file, log);
    expect(await checkHeartbeat(file)).toBe(0);
  });

  it('un battement impossible à écrire est journalisé, sans rejet', async () => {
    await expect(touchHeartbeat(join(dir, 'absent', 'beat'), log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('battement non écrit'));
  });

  it('un chemin qui est un dossier est journalisé aussi', async () => {
    await touchHeartbeat(dir, log);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining(dir));
  });
});
