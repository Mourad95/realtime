import { Body, Controller, Get, Headers, Inject, Post, Res } from '@nestjs/common';
import type { Outcome } from './service';

export const SCORE_EDIT = Symbol('SCORE_EDIT');
export type ScoreEditHandler = (raw: unknown, cookie: string | undefined) => Promise<Outcome>;

/** Le sous-ensemble de la réponse Fastify dont la route a besoin. */
interface StatusReply {
  status(code: number): unknown;
}

@Controller()
export class AssistantController {
  constructor(@Inject(SCORE_EDIT) private readonly handle: ScoreEditHandler) {}

  /** nginx route `/api/assistant/` vers ce service, chemin conservé. Le cookie du navigateur est relayé au HUB, jamais lu ici. */
  @Post('api/assistant/score-edit')
  async scoreEdit(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<Outcome['body']> {
    const outcome = await this.handle(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
