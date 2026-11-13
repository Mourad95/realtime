import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { EMPTY, Observable, from, interval } from 'rxjs';
import { catchError, exhaustMap, filter, takeUntil } from 'rxjs/operators';
import { judgedSession } from './request-session';
import { WebSessionGate } from './web-session-gate';

export const SESSION_RECHECK_MS = 60_000;

/**
 * Rejuge la session d'un flux ouvert toutes les minutes et le complète dès
 * qu'elle est révoquée ou expirée : une déconnexion ferme le flux en une minute
 * au plus. Le navigateur se reconnecte, et WebSessionGuard lui répond 401.
 *
 * Une lecture en échec ne ferme rien : la coupure de Redis ferme déjà tous les
 * flux (`takeUntil(redisHealth.unavailable$)`, events.controller.ts).
 */
@Injectable()
export class SessionRecheckInterceptor implements NestInterceptor {
  constructor(private readonly gate: WebSessionGate) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const claims = judgedSession(context.switchToHttp().getRequest<object>());
    if (claims === undefined) return next.handle();
    const ended$ = interval(SESSION_RECHECK_MS).pipe(
      exhaustMap(() => from(this.gate.judge(claims, Date.now())).pipe(catchError(() => EMPTY))),
      filter((verdict) => verdict !== 'valid'),
    );
    return next.handle().pipe(takeUntil(ended$));
  }
}
