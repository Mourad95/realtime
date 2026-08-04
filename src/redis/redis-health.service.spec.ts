import { describe, it, expect } from 'vitest';
import { RedisHealthService } from './redis-health.service';

describe('RedisHealthService', () => {
  it("démarre 'unknown', considéré sain (mode connectRedis:false / avant le premier statut réel)", () => {
    const health = new RedisHealthService();

    expect(health.snapshot()).toEqual({ status: 'unknown', healthy: true });
  });

  it("devient sain sur 'connected'", () => {
    const health = new RedisHealthService();

    health.setStatus('connected');

    expect(health.snapshot()).toEqual({ status: 'connected', healthy: true });
  });

  // Contrefactuel (vérifié, cf. FINAL-fix-report.md) : `isHealthy()` retourné
  // toujours `true` (garde retirée) fait échouer ce test avec :
  //   AssertionError: expected { status: 'reconnecting', healthy: true } to deeply equal { status: 'reconnecting', healthy: false }
  it.each(['disconnected', 'reconnecting'] as const)("devient dégradé sur '%s'", (status) => {
    const health = new RedisHealthService();
    health.setStatus('connected');

    health.setStatus(status);

    expect(health.snapshot()).toEqual({ status, healthy: false });
  });

  it("unavailable$ n'émet PAS à l'état initial 'unknown' (aucun setStatus() encore appelé)", () => {
    const health = new RedisHealthService();
    let emitted = false;
    const sub = health.unavailable$.subscribe(() => {
      emitted = true;
    });

    expect(emitted).toBe(false);
    sub.unsubscribe();
  });

  it("unavailable$ émet sur une transition hors 'connected', pas sur 'connected'", () => {
    const health = new RedisHealthService();
    let count = 0;
    const sub = health.unavailable$.subscribe(() => {
      count++;
    });

    health.setStatus('connected');
    expect(count).toBe(0);

    health.setStatus('reconnecting');
    expect(count).toBe(1);

    sub.unsubscribe();
  });
});
