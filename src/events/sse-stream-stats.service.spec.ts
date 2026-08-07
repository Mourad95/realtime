import { describe, it, expect } from 'vitest';
import { SseStreamStats } from './sse-stream-stats.service';

describe('SseStreamStats', () => {
  it('compte les ouvertures en cumul et les flux actifs en jauge', () => {
    const stats = new SseStreamStats();

    stats.opened();
    stats.opened();
    stats.opened();
    stats.closed();

    // `opened` ne redescend jamais : c'est ce qui permet de distinguer
    // « aucun client depuis le démarrage » de « les clients sont partis ».
    expect(stats.snapshot()).toEqual({ opened: 3, active: 2, resumeAttempts: 0 });
  });

  // La jauge est maintenue indépendamment du cumul, pas dérivée de lui. Une
  // valeur négative signalerait un défaut de câblage (un `closed()` sans
  // `opened()`), mais l'exposer telle quelle rendrait le diagnostic plus
  // difficile, pas plus facile.
  it('ne descend jamais sous zéro', () => {
    const stats = new SseStreamStats();

    stats.closed();

    expect(stats.snapshot()).toEqual({ opened: 0, active: 0, resumeAttempts: 0 });
  });
});
