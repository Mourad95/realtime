import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { rememberSession } from './request-session';
import { verifySessionCookie } from './session-cookie';
import { WebSessionGate } from './web-session-gate';
import { SessionClaims, SessionVerdict } from './web-session';

interface RequestWithCookieHeader {
  headers: { cookie?: string };
}

/**
 * `GET /api/events` refuse une session expirée ou révoquée (wiki ADR-0047) :
 * 401. Marqueurs illisibles : 503, la session n'est pas jugée. Les deux
 * ferment l'`EventSource` ; hub/front sonde alors la session sur hub/api et
 * ne reconnecte, avec backoff, que si elle vit encore (hub/front,
 * `useRealtimeConnection.ts` § `source.onerror`). Une session admise est
 * retenue pour SessionRecheckInterceptor, qui la rejuge pendant le flux.
 */
@Injectable()
export class WebSessionGuard implements CanActivate {
  private readonly logger = new Logger(WebSessionGuard.name);
  // Une ligne par panne, pas une par onglet qui se reconnecte.
  private failing = false;

  constructor(private readonly gate: WebSessionGate) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithCookieHeader>();
    const claims = verifySessionCookie(req.headers.cookie);
    const verdict = await this.judge(claims);
    if (verdict !== 'valid') {
      throw new UnauthorizedException();
    }
    rememberSession(req, claims);
    return true;
  }

  private async judge(claims: SessionClaims): Promise<SessionVerdict> {
    try {
      const verdict = await this.gate.judge(claims, Date.now());
      if (this.failing) this.logger.log('Marqueurs de session de nouveau lisibles');
      this.failing = false;
      return verdict;
    } catch (err) {
      if (!this.failing) {
        this.logger.warn(`Session non jugée, marqueurs Redis illisibles (503 jusqu'au retour) : ${(err as Error).message}`);
      }
      this.failing = true;
      throw new ServiceUnavailableException();
    }
  }
}
