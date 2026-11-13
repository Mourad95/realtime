import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { verifySessionCookie } from './session-cookie';
import { WebSessionGate } from './web-session-gate';
import { SessionVerdict } from './web-session';

interface RequestWithCookieHeader {
  headers: { cookie?: string };
}

/**
 * `GET /api/events` refuse une session expirée ou révoquée (wiki ADR-0047) :
 * 401. Marqueurs illisibles : 503, la session n'est pas jugée. Les deux
 * ferment l'`EventSource` ; hub/front sonde alors la session sur hub/api et
 * ne reconnecte, avec backoff, que si elle vit encore (hub/front,
 * `useRealtimeConnection.ts` § `source.onerror`).
 */
@Injectable()
export class WebSessionGuard implements CanActivate {
  private readonly logger = new Logger(WebSessionGuard.name);

  constructor(private readonly gate: WebSessionGate) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<RequestWithCookieHeader>();
    const claims = verifySessionCookie(req.headers.cookie);
    let verdict: SessionVerdict;
    try {
      verdict = await this.gate.judge(claims, Date.now());
    } catch (err) {
      this.logger.warn(`Session non jugée, marqueurs Redis illisibles : ${(err as Error).message}`);
      throw new ServiceUnavailableException();
    }
    if (verdict !== 'valid') {
      throw new UnauthorizedException();
    }
    return true;
  }
}
