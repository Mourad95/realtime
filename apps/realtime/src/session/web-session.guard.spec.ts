import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ExecutionContext, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { sign as signJwt } from 'jsonwebtoken';
import { EventsController } from '../events/events.controller';
import { judgedSession } from './request-session';
import { SessionRecheckInterceptor } from './session-recheck.interceptor';
import { SessionVerdict } from './web-session';
import { WebSessionGate } from './web-session-gate';
import { WebSessionGuard } from './web-session.guard';

const previousSecret = process.env.JWT_SECRET;

beforeEach(() => {
  // Chaîne locale de test, sans lien avec un secret réel.
  process.env.JWT_SECRET = 'test-secret';
});

afterEach(() => {
  if (previousSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previousSecret;
  vi.restoreAllMocks();
});

function requestWith(claims: Record<string, unknown>) {
  const req = { headers: { cookie: `token=${signJwt(claims, 'test-secret')}` } };
  const context = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { req, context };
}

function guardJudging(...outcomes: Array<SessionVerdict | Error>) {
  const judge = vi.fn<WebSessionGate['judge']>();
  for (const outcome of outcomes) {
    if (outcome instanceof Error) judge.mockRejectedValueOnce(outcome);
    else judge.mockResolvedValueOnce(outcome);
  }
  return new WebSessionGuard({ judge } as unknown as WebSessionGate);
}

describe('WebSessionGuard', () => {
  it('retient la session admise pour le recontrôle', async () => {
    const { req, context } = requestWith({ userId: 'u1', sid: 's1' });

    await expect(guardJudging('valid').canActivate(context)).resolves.toBe(true);
    expect(judgedSession(req)).toMatchObject({ userId: 'u1', sid: 's1' });
  });

  it('refuse une session révoquée sans la retenir', async () => {
    const { req, context } = requestWith({ userId: 'u1', sid: 's1' });

    await expect(guardJudging('revoked').canActivate(context)).rejects.toThrow(UnauthorizedException);
    expect(judgedSession(req)).toBeUndefined();
  });

  it('journalise une panne une fois, puis son retour', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const guard = guardJudging(new Error('NOPERM'), new Error('NOPERM'), 'valid');
    const { context } = requestWith({ userId: 'u1', sid: 's1' });

    await expect(guard.canActivate(context)).rejects.toThrow(ServiceUnavailableException);
    await expect(guard.canActivate(context)).rejects.toThrow(ServiceUnavailableException);
    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(warn).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledOnce();
  });

  it('est branché avec le recontrôle sur GET /api/events', () => {
    const interceptors: unknown[] = Reflect.getMetadata(
      INTERCEPTORS_METADATA,
      Object.getOwnPropertyDescriptor(EventsController.prototype, 'stream')?.value as object,
    );

    expect(interceptors).toContain(SessionRecheckInterceptor);
  });
});
