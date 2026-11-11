import { Injectable } from '@nestjs/common';
import { Observable, Subject } from 'rxjs';
import { filter, map } from 'rxjs/operators';

// Valeurs réellement émises par `microservice.status` (NestJS ServerRedis —
// voir node_modules/@nestjs/microservices/server/server-redis.js,
// RedisStatus). Alimenté DEPUIS ce transport, pas depuis un client ioredis
// dédié : le statut exposé ici doit refléter le VRAI canal qui reçoit
// conversion.step / credits.updated, pas un healthcheck parallèle
// susceptible de diverger de lui.
export type RedisConnectionStatus = 'connected' | 'disconnected' | 'reconnecting';

export interface RedisHealthSnapshot {
  status: RedisConnectionStatus | 'unknown';
  healthy: boolean;
  /**
   * Canaux dont la souscription a été refusée (ACL Redis sans le canal), retentés par
   * `SafeServerRedis`. Sans effet sur `healthy` : redémarrer ne corrige pas une ACL, et les
   * autres canaux restent relayés ; un tableau non vide se lit sur `/health`.
   */
  refusedChannels: string[];
}

/**
 * Revue finale de branche (C2) : « Redis injoignable » était le mode de
 * panne le plus important de la spec (§5) et RIEN ne l'implémentait — aucun
 * écouteur error/end/reconnecting, `/health` inconditionnel à `{status:'ok'}`.
 * Un service qui répond 200 tout en n'écoutant plus aucun canal est
 * exactement le symptôme que cette migration existe pour éliminer (même
 * raisonnement que les gardes REDIS_HOST/JWT_SECRET de main.ts, mais côté
 * runtime plutôt qu'au démarrage).
 *
 * `unknown` est l'état initial, avant tout événement de statut — jamais pris
 * pour `connected` (voir `isHealthy()`), donc `/health` ne peut jamais
 * répondre "ok" avant que le microservice Redis ait réellement confirmé une
 * connexion.
 */
@Injectable()
export class RedisHealthService {
  private status: RedisConnectionStatus | 'unknown' = 'unknown';
  private readonly changes = new Subject<RedisConnectionStatus>();
  private refusedChannels: string[] = [];

  setStatus(status: RedisConnectionStatus): void {
    this.status = status;
    this.changes.next(status);
  }

  // 'unknown' compte comme sain : c'est l'état de `buildApp({ connectRedis:
  // false })` (mode explicitement réservé aux tests qui n'exercent pas le
  // canal Redis, cf. main.ts) — Redis n'y est délibérément PAS géré, donc
  // rien à dégrader. Seul un statut RÉELLEMENT observé comme non connecté
  // ('disconnected' | 'reconnecting') doit faire basculer /health : le but
  // (C2) est de rendre actionnable une perte de connexion RÉELLE, pas
  // d'inventer un nouveau mode de panne sur la fenêtre de démarrage ou sur
  // un mode où Redis n'est pas censé être surveillé.
  isHealthy(): boolean {
    return this.status !== 'disconnected' && this.status !== 'reconnecting';
  }

  setRefusedChannels(channels: string[]): void {
    this.refusedChannels = [...channels];
  }

  snapshot(): RedisHealthSnapshot {
    return { status: this.status, healthy: this.isHealthy(), refusedChannels: [...this.refusedChannels] };
  }

  // Émet chaque fois que le statut QUITTE 'connected' — le signal "flux SSE
  // à fermer" (EventsController.buildStream, T6/T8 : fermer pour forcer
  // resnapshot au retour, spec §5). Pas de répétition à chaque tentative de
  // reconnexion : `microservice.status` (main.ts) applique déjà
  // `distinctUntilChanged()` en amont (Server.status, @nestjs/microservices),
  // donc un statut qui reste 'reconnecting' sur plusieurs tentatives ne
  // pousse qu'UNE fois dans ce Subject.
  get unavailable$(): Observable<void> {
    return this.changes.asObservable().pipe(
      filter((status) => status !== 'connected'),
      map(() => undefined),
    );
  }
}
