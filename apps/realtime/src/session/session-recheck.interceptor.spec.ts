import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { Subject } from 'rxjs';
import { rememberSession } from './request-session';
import { SESSION_RECHECK_MS, SessionRecheckInterceptor } from './session-recheck.interceptor';
import { SessionVerdict } from './web-session';
import { WebSessionGate } from './web-session-gate';

const claims = { userId: 'u1', authAt: 1, sid: 's1' };

function contextOf(req: object): ExecutionContext {
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function open(judge: () => Promise<SessionVerdict>, remembered = true) {
  const req = {};
  if (remembered) rememberSession(req, claims);
  const gate = { judge: vi.fn<WebSessionGate['judge']>(judge) };
  const source = new Subject<string>();
  const handler: CallHandler = { handle: () => source };
  const received: string[] = [];
  const state = { completed: false };
  new SessionRecheckInterceptor(gate as unknown as WebSessionGate).intercept(contextOf(req), handler).subscribe({
    next: (value) => received.push(value as string),
    complete: () => {
      state.completed = true;
    },
  });
  return { gate, source, received, state };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionRecheckInterceptor', () => {
  it('laisse passer le flux tant que la session vit', async () => {
    const { gate, source, received, state } = open(() => Promise.resolve('valid'));

    source.next('a');
    await vi.advanceTimersByTimeAsync(2 * SESSION_RECHECK_MS);
    source.next('b');

    expect(received).toEqual(['a', 'b']);
    expect(gate.judge).toHaveBeenCalledTimes(2);
    expect(gate.judge.mock.calls[0][0]).toBe(claims);
    expect(state.completed).toBe(false);
  });

  it.each<SessionVerdict>(['revoked', 'expired'])('complète le flux d’une session %s', async (verdict) => {
    const { source, received, state } = open(() => Promise.resolve(verdict));

    await vi.advanceTimersByTimeAsync(SESSION_RECHECK_MS);
    source.next('après');

    expect(state.completed).toBe(true);
    expect(received).toEqual([]);
  });

  it('ne ferme rien sur une lecture en échec', async () => {
    const { state } = open(() => Promise.reject(new Error('Connection is closed.')));

    await vi.advanceTimersByTimeAsync(3 * SESSION_RECHECK_MS);

    expect(state.completed).toBe(false);
  });

  it('ne rejuge pas une requête que le guard n’a pas admise', async () => {
    const { gate, state } = open(() => Promise.resolve('revoked'), false);

    await vi.advanceTimersByTimeAsync(SESSION_RECHECK_MS);

    expect(gate.judge).not.toHaveBeenCalled();
    expect(state.completed).toBe(false);
  });
});
