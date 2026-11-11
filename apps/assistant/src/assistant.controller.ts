import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { ScoreAnalyzeReply } from './analysis/analyze';
import type { Outcome as ReplyOutcome } from './pipeline';
import type { AppendOutcome, ListOutcome, ReadOutcome, RemoveOutcome } from './conversation-routes';
import type { EraseOutcome } from './erase';
import type { RouteOutcome } from './route/route';
import type { FeedbackOutcome } from './feedback';
import type { Outcome, QuotaOutcome, UndoneOutcome } from './service';

export const ASSISTANT = Symbol('ASSISTANT');
export type ScoreEditHandler = (raw: unknown, cookie: string | undefined) => Promise<Outcome>;
export type QuotaHandler = (cookie: string | undefined) => Promise<QuotaOutcome>;
export type AppliedHandler = (raw: unknown, cookie: string | undefined) => Promise<QuotaOutcome>;
export type UndoneHandler = (raw: unknown, cookie: string | undefined) => Promise<UndoneOutcome>;
export type AnalyzeOutcome = ReplyOutcome<ScoreAnalyzeReply>;
export type ScoreAnalyzeHandler = (raw: unknown, cookie: string | undefined) => Promise<AnalyzeOutcome>;
export type RouteHandler = (raw: unknown, cookie: string | undefined) => Promise<RouteOutcome>;
export type FeedbackHandler = (raw: unknown, cookie: string | undefined) => Promise<FeedbackOutcome>;
export type ConversationsHandler = (scoreId: unknown, cookie: string | undefined) => Promise<ListOutcome>;
export type ConversationHandler = (id: unknown, cookie: string | undefined) => Promise<ReadOutcome>;
export type AppendHandler = (id: unknown, raw: unknown, cookie: string | undefined) => Promise<AppendOutcome>;
export type RemoveHandler = (id: unknown, cookie: string | undefined) => Promise<RemoveOutcome>;
export type EraseHandler = (raw: unknown, secret: unknown) => Promise<EraseOutcome>;
export interface AssistantHandlers {
  scoreEdit: ScoreEditHandler;
  quota: QuotaHandler;
  applied: AppliedHandler;
  undone: UndoneHandler;
  scoreAnalyze: ScoreAnalyzeHandler;
  route: RouteHandler;
  feedback: FeedbackHandler;
  conversations: ConversationsHandler;
  conversation: ConversationHandler;
  appendMessages: AppendHandler;
  removeConversation: RemoveHandler;
  erase: EraseHandler;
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

  /** Une question sur la partition ou le roll (profil Analyse) : une réponse écrite, jamais une modification. */
  @Post('api/assistant/score-analyze')
  async scoreAnalyze(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<AnalyzeOutcome['body']> {
    const outcome = await this.handlers.scoreAnalyze(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** L'aiguilleur : un message, le profil qui le traite (Modifier, Analyse ou les deux), avant tout autre appel. */
  @Post('api/assistant/route')
  async route(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<RouteOutcome['body']> {
    const outcome = await this.handlers.route(body, cookie);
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

  /** 👍 ou 👎 sous une réponse de Chopy, ou l'avis retiré : pour le journal seulement. */
  @Post('api/assistant/feedback')
  async feedback(@Body() body: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<FeedbackOutcome['body']> {
    const outcome = await this.handlers.feedback(body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** L'historique de Chopy pour une transcription : les conversations, la plus récente d'abord, sans leurs messages. */
  @Get('api/assistant/conversations')
  async conversations(@Query('scoreId') scoreId: unknown, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<ListOutcome['body']> {
    const outcome = await this.handlers.conversations(scoreId, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** Une conversation de l'historique, pour la rouvrir. */
  @Get('api/assistant/conversations/:id')
  async conversation(@Param('id') id: string, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<ReadOutcome['body']> {
    const outcome = await this.handlers.conversation(id, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** Les messages d'un échange, rangés à sa fin ; la conversation naît au premier. Hors forfait. */
  @Post('api/assistant/conversations/:id/messages')
  @HttpCode(200)
  async appendMessages(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('cookie') cookie: string | undefined,
    @Res({ passthrough: true }) reply: StatusReply,
  ): Promise<AppendOutcome['body']> {
    const outcome = await this.handlers.appendMessages(id, body, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** Supprime une conversation de l'historique ; 204 qu'elle existe encore ou non. */
  @Delete('api/assistant/conversations/:id')
  async removeConversation(@Param('id') id: string, @Headers('cookie') cookie: string | undefined, @Res({ passthrough: true }) reply: StatusReply): Promise<RemoveOutcome['body']> {
    const outcome = await this.handlers.removeConversation(id, cookie);
    reply.status(outcome.status);
    return outcome.body;
  }

  /** La purge d'un compte supprimé, appelée par le HUB seul : nginx la réserve à son réseau, le secret partagé la garde. */
  @Post('api/assistant/internal/erase')
  @HttpCode(200)
  async erase(@Body() body: unknown, @Headers('x-internal-secret') secret: unknown, @Res({ passthrough: true }) reply: StatusReply): Promise<EraseOutcome['body']> {
    const outcome = await this.handlers.erase(body, secret);
    reply.status(outcome.status);
    return outcome.body;
  }

  @Get('health')
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }
}
