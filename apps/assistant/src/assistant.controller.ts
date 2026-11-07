import { Body, Controller, Get, Headers, Inject, Post, Res } from '@nestjs/common';
import type { Outcome, QuotaOutcome, UndoneOutcome } from './service';

export const ASSISTANT = Symbol('ASSISTANT');
export type ScoreEditHandler = (raw: unknown, cookie: string | undefined) => Promise<Outcome>;
export type QuotaHandler = (cookie: string | undefined) => Promise<QuotaOutcome>;
export type AppliedHandler = (raw: unknown, cookie: string | undefined) => Promise<QuotaOutcome>;
export type UndoneHandler = (raw: unknown, cookie: string | undefined) => Promise<UndoneOutcome>;
export interface AssistantHandlers {
  scoreEdit: ScoreEditHandler;
  quota: QuotaHandler;
  applied: AppliedHandler;
  undone: UndoneHandler;
}

/** Le sous-ensemble de la réponse Fastify dont la route a besoin. */
interface StatusReply {
  status(code: number): unknown;
}

@Controller()
export class AssistantController {
  constructor(@Inject(ASSISTANT) private readonly handlers: AssistantHandlers) {}

  /** nginx route `/api/assistant/` vers ce service, chemin conservé. Le cookie du navigateur est relayé au HUB, jamais lu ici. */
  @Post('api/assistant/score-edit')
  async scoreEdit(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<Outcome['body']> {
    const outcome = await this.handlers.scoreEdit(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** La jauge du bouton Forfait de Chopy. */
  @Get('api/assistant/quota')
  async quota(@Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<QuotaOutcome['body']> {
    const outcome = await this.handlers.quota(cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** Le front signale qu'une modification rendue par Chopy s'est appliquée : c'est elle qui compte au forfait. */
  @Post('api/assistant/applied')
  async applied(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<QuotaOutcome['body']> {
    const outcome = await this.handlers.applied(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** L'utilisateur a annulé une modification de Chopy par « Annuler » : le journal le note, le forfait ne bouge pas. */
  @Post('api/assistant/undone')
  async undone(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<UndoneOutcome['body']> {
    const outcome = await this.handlers.undone(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
