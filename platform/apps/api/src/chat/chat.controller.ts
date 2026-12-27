import { FlipkartTicketService } from '../portal/flipkart-ticket.service';
import { FlipkartBrandApprovalService } from '../portal/flipkart-brand-approval.service';
import { AmazonTicketService } from '../portal/amazon-ticket.service';
import { PortalBotService } from '../portal/portal-bot.service';
import { FlipkartMappingService } from '../portal/flipkart-mapping.service';
import { FlipkartReportsService } from '../portal/flipkart-reports.service';
import { AmazonReportsService } from '../portal/amazon-reports.service';
import { FlipkartListingService } from '../portal/flipkart-listing.service';
import { FlipkartFastListingService } from '../portal/flipkart-fast-listing.service';
import { TestClientPurgeService } from '../admin/test-client-purge.service';
import { BadRequestException, Body, Controller, Get, HttpCode, MessageEvent, Param, Patch, Post, Query, Sse } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { filter, from, interval, map, merge, Observable, switchMap } from 'rxjs';
import { CurrentUser, CustomerOnly, StaffOnly } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { AccessService } from '../common/access.service';
import { ChainService } from '../chain/chain.service';
import { ChatService, type ChatEvent } from './chat.service';
import { ManagerAgentService } from './manager-agent.service';
import { AgentEvalsService } from './agent-evals.service';
import { PipelineService } from './pipeline.service';
import { SpApiService } from '../connectors/spapi.service';

const HEARTBEAT_MS = 25_000;
const heartbeat = () => interval(HEARTBEAT_MS).pipe(map((): MessageEvent => ({ type: 'ping', data: {} })));

/** Client side of Manager Chat Support. */
@Controller('chat')
@CustomerOnly()
export class ChatController {
  constructor(private readonly chat: ChatService, private readonly fkTicket: FlipkartTicketService) {}

  @Get('marketplace-tickets') tickets(@CurrentUser() u: AuthUser) { return this.fkTicket.listForClient(u.organizationId!, u.id); }
  @Post('marketplace-tickets/:id/seen') @HttpCode(200) ticketSeen(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { messages?: number }) { return this.fkTicket.markSeen(u, id, b?.messages); }
  @Get() history(@CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('before') before?: string) { return this.chat.history(u, u.organizationId!, { q, before }); }
  @Post('messages') send(@CurrentUser() u: AuthUser, @Body() body: unknown) { return this.chat.send(u, u.organizationId!, body); }
  @Post('read') @HttpCode(200) read(@CurrentUser() u: AuthUser) { return this.chat.markRead(u, u.organizationId!); }

  /** Server-Sent Events: the client's own conversation, internal notes excluded at the source. */
  @Sse('stream') @SkipThrottle()
  stream(@CurrentUser() u: AuthUser): Observable<MessageEvent> {
    const own = this.chat.events.pipe(
      filter((e: ChatEvent) => e.organizationId === u.organizationId && !(e.type === 'message' && e.internal)),
      map((e): MessageEvent => ({ type: e.type, data: e })),
    );
    return merge(own, heartbeat());
  }
}

/** Staff side: inbox, replies, internal notes, routing chat requests to the orchestrator. */
@Controller('ops/chats')
@StaffOnly()
export class OpsChatController {
  constructor(private readonly chat: ChatService, private readonly access: AccessService, private readonly agent: ManagerAgentService, private readonly pipelines: PipelineService) {}

  /** Manager pipelines for this client (seller-account registration / admin access) and the team's actions on them. */
  /** Private owner ↔ AI manager chat for this client (never shown to the client). */
  @Get(':orgId/owner-chat') @StaffOnly('SUPER_ADMIN') async ownerChat(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string) { await this.access.assertOrg(u, orgId); return this.agent.ownerMessages(orgId); }
  @Post(':orgId/owner-chat') @HttpCode(200) @StaffOnly('SUPER_ADMIN') async ownerChatSend(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Body() body: unknown) { await this.access.assertOrg(u, orgId); return this.agent.ownerSend(u, orgId, body); }
  @Get(':orgId/pipelines') async pipelineList(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string) { await this.access.assertOrg(u, orgId); return this.pipelines.list(orgId); }
  @Post(':orgId/pipelines/:runId/cancel') @HttpCode(200) async pipelineCancel(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Param('runId') runId: string) { await this.access.assertOrg(u, orgId); return this.pipelines.teamCancel(u, orgId, runId); }
  @Post(':orgId/pipelines/:runId/advance') @HttpCode(200) async pipelineAdvance(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Param('runId') runId: string, @Body() body: unknown) { await this.access.assertOrg(u, orgId); return this.pipelines.teamAdvance(u, orgId, runId, body); }
  @Post(':orgId/pipelines/:runId/otp') @HttpCode(200) async pipelineOtp(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Param('runId') runId: string) { await this.access.assertOrg(u, orgId); return this.pipelines.takeOtp(u, orgId, runId); }
  @Post(':orgId/pipelines/:runId/secrets/:field') @HttpCode(200) async pipelineSecret(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Param('runId') runId: string, @Param('field') field: string) { await this.access.assertOrg(u, orgId); return this.pipelines.reveal(u, orgId, runId, field); }

  @Get() inbox(@CurrentUser() u: AuthUser) { return this.chat.inbox(u); }

  @Sse('stream') @SkipThrottle()
  stream(@CurrentUser() u: AuthUser): Observable<MessageEvent> {
    // Access is evaluated per event so new assignments take effect without reconnecting.
    const events = this.chat.events.pipe(
      switchMap((e: ChatEvent) => from(this.access.canAccessOrg(u, e.organizationId).then((ok) => (ok ? e : null)))),
      filter((e): e is ChatEvent => e !== null),
      map((e): MessageEvent => ({ type: e.type, data: e })),
    );
    return merge(events, heartbeat());
  }

  @Get(':orgId') history(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Query('q') q?: string, @Query('before') before?: string) { return this.chat.history(u, orgId, { q, before }); }
  @Post(':orgId/messages') send(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Body() body: unknown) { return this.chat.send(u, orgId, body); }
  @Post(':orgId/read') @HttpCode(200) read(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string) { return this.chat.markRead(u, orgId); }
  @Post(':orgId/requests') createRequest(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Body() body: unknown) { return this.chat.createRequest(u, orgId, body); }

  /** Manager agent for this client: on/off (team takes over) and what it has saved. */
  @Get(':orgId/agent') async agentState(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string) {
    await this.access.assertOrg(u, orgId);
    const conv = await this.chat.conversationState(orgId);
    return { enabled: this.agent.enabled, paused: conv.agentPaused, memory: await this.agent.memory(orgId) };
  }
  @Patch(':orgId/agent') async agentPause(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Body() b: { paused?: boolean }) {
    await this.access.assertOrg(u, orgId);
    return this.agent.setPaused(orgId, b?.paused === true);
  }
}

@Controller('admin')
@StaffOnly('SUPER_ADMIN', 'OPERATIONS_MANAGER')
export class AdminClientsController {
  constructor(private readonly chain: ChainService, private readonly fast: FlipkartFastListingService, private readonly chat: ChatService, private readonly agent: ManagerAgentService, private readonly evals: AgentEvalsService, private readonly spapi: SpApiService, private readonly purge: TestClientPurgeService, private readonly bot: PortalBotService, private readonly fkMap: FlipkartMappingService, private readonly fkReports: FlipkartReportsService, private readonly fkListing: FlipkartListingService, private readonly amzReports: AmazonReportsService, private readonly fkTicket: FlipkartTicketService, private readonly amzTicket: AmazonTicketService, private readonly fkBrand: FlipkartBrandApprovalService) {}

  /** Portal bot probe (super admin): run a few steps in Seller Hub / Seller Central and get screenshots back. */
  @Post('portal-bot/probe') @HttpCode(200) @StaffOnly('SUPER_ADMIN') probe(@CurrentUser() u: AuthUser, @Body() body: unknown) { return this.bot.startProbe(u, body); }
  @Get('portal-bot/probe/:id') @StaffOnly('SUPER_ADMIN') probeResult(@Param('id') id: string) { return this.bot.getProbe(id); }

  /** Flipkart mapping bot (safety mode): runs stop before Submit; the owner approves or rejects each run here. */
  /** Flipkart report files (Orders + Settled Transactions) for a month: start now / list. */
  /** marketplace AMAZON = Amazon CA files (MTR B2B/B2C + seller fee invoices); otherwise Flipkart (purpose PL or CA). */
  @Post('portal-bot/reports') @HttpCode(200) @StaffOnly('SUPER_ADMIN') fetchReports(@CurrentUser() u: AuthUser, @Body() b: { organizationId?: string; period?: string; purpose?: 'PL' | 'CA'; marketplace?: 'FLIPKART' | 'AMAZON' }) {
    if (b?.marketplace === 'AMAZON') return b?.purpose === 'PL' ? this.amzReports.startPl(u, String(b?.organizationId ?? ''), String(b?.period ?? '')) : this.amzReports.start(u, String(b?.organizationId ?? ''), String(b?.period ?? ''));
    return this.fkReports.start(u, String(b?.organizationId ?? ''), String(b?.period ?? ''), b?.purpose ?? 'PL');
  }
  @Get('portal-bot/reports') @StaffOnly('SUPER_ADMIN') reportFetches() { return this.fkReports.list(); }
  /** Flipkart new listing (being built step by step): preview what the bot does so far for a request. */
  @Post('portal-bot/new-listing-try') @HttpCode(200) @StaffOnly('SUPER_ADMIN') newListingTry(@CurrentUser() u: AuthUser, @Body() b: Parameters<FlipkartListingService['tryVertical']>[1]) { return this.fkListing.tryVertical(u, b); }
  @Post('portal-bot/new-listing/:requestId') @HttpCode(200) @StaffOnly('SUPER_ADMIN') newListingPreview(@CurrentUser() u: AuthUser, @Param('requestId') requestId: string, @Body() b: { fresh?: boolean }) { return this.fkListing.preview(u, requestId, b?.fresh === true); }
  @Post('agent/:orgId/profile-check') @HttpCode(200) @StaffOnly('SUPER_ADMIN') profileCheck(@Param('orgId') orgId: string) { return this.agent.profileCheckNow(orgId); }
  @Post('agent/:orgId/nudge') @HttpCode(200) @StaffOnly('SUPER_ADMIN') async nudge(@Param('orgId') orgId: string, @Body() b: { info?: string }) { await this.agent.enqueue(orgId, typeof b?.info === 'string' && b.info.trim() ? b.info.trim() : 'Continue the current pipeline step.'); return { queued: true }; }
  @Post('portal-bot/ticket/:pipelineRunId') @HttpCode(200) @StaffOnly('SUPER_ADMIN') ticketRun(@Param('pipelineRunId') id: string) { return this.fkTicket.fromPipeline(id); }
  /** All clients' Flipkart / Amazon tickets (Ops → Tickets). */
  @Get('marketplace-tickets') allTickets() { return this.fkTicket.listForClient(null); }
  @Post('portal-bot/ticket-follow-up/:ticketId') @HttpCode(200) @StaffOnly('SUPER_ADMIN') ticketFollowUp(@Param('ticketId') t: string) { return this.fkTicket.followUpLatest(t); }
  @Get('portal-bot/ticket-peek/:ticketId') @StaffOnly('SUPER_ADMIN') ticketPeek(@Param('ticketId') t: string) { return this.fkTicket.peek(t); }
  @Post('portal-bot/ticket-check') @HttpCode(200) @StaffOnly('SUPER_ADMIN') ticketCheck() { return this.fkTicket.checkAll(null); }
  @Post('portal-bot/amazon-case-test') @HttpCode(200) @StaffOnly('SUPER_ADMIN') amazonCaseTest(@CurrentUser() u: AuthUser, @Body() b: Parameters<AmazonTicketService['test']>[1]) { return this.amzTicket.test(u, b); }
  @Post('portal-bot/ticket-test') @HttpCode(200) @StaffOnly('SUPER_ADMIN') ticketTest(@CurrentUser() u: AuthUser, @Body() b: Parameters<FlipkartTicketService['test']>[1]) { return this.fkTicket.test(u, b); }
  @Post('portal-bot/brand-approval-test') @HttpCode(200) @StaffOnly('SUPER_ADMIN') brandTest(@CurrentUser() u: AuthUser, @Body() b: Parameters<FlipkartBrandApprovalService['test']>[1]) { return this.fkBrand.test(u, b); }
  @Get('portal-bot/runs') @StaffOnly('SUPER_ADMIN') runs(@Query('organizationId') organizationId?: string, @Query('kind') kind?: string) { return this.fkMap.list({ organizationId, kind }); }
  @Get('portal-bot/runs/:id') @StaffOnly('SUPER_ADMIN') run(@Param('id') id: string) { return this.fkMap.get(id); }
  @Post('portal-bot/mapping/:requestId') @HttpCode(200) @StaffOnly('SUPER_ADMIN') prepareMapping(@CurrentUser() u: AuthUser, @Param('requestId') requestId: string, @Query('review') review?: string) { return this.fkMap.prepare(u, requestId, review === '1'); }
  @Post('portal-bot/runs/:id/sent-by-hand') @HttpCode(200) @StaffOnly('SUPER_ADMIN') sentByHand(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.fkListing.sentByHand(u, id); }
  @Post('portal-bot/runs/:id/approve') @HttpCode(200) @StaffOnly('SUPER_ADMIN') async approveRun(@CurrentUser() u: AuthUser, @Param('id') id: string) { const k = (await this.fkMap.get(id)).kind; if (k === 'FLIPKART_BRAND_APPROVAL') throw new BadRequestException('Brand approval runs are not approved here (dry runs never submit)'); return k === 'AMAZON_TICKET' ? this.amzTicket.approve(u, id) : k === 'FLIPKART_TICKET' ? this.fkTicket.approve(u, id) : k === 'FLIPKART_NEW_LISTING' ? this.fkListing.approve(u, id) : this.fkMap.approve(u, id); }
  @Post('portal-bot/runs/:id/confirm') @HttpCode(200) @StaffOnly('SUPER_ADMIN') confirmRun(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.fkMap.confirm(u, id); }
  @Post('portal-bot/runs/:id/check-live') @HttpCode(200) @StaffOnly('SUPER_ADMIN') checkLive(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.fkMap.checkLive(u, [id]); }
  @Post('portal-bot/fast-listing') @HttpCode(200) @StaffOnly('SUPER_ADMIN') fastCopies(@CurrentUser() u: AuthUser, @Body() b: { organizationId?: string; sourceSku?: string; count?: number; dry?: boolean }) { return this.fast.startAsStaff(u, b); }
  @Post('portal-bot/new-listing/:requestId/sku') @HttpCode(200) @StaffOnly('SUPER_ADMIN') listingSku(@CurrentUser() u: AuthUser, @Param('requestId') requestId: string, @Body() b: { sku?: string }) { return this.fkListing.setSku(u, requestId, String(b?.sku ?? '')); }
  @Post('portal-bot/new-listings/stop/:orgId') @HttpCode(200) @StaffOnly('SUPER_ADMIN') stopListings(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string) { return this.fkListing.stopAll(u, orgId); }
  @Post('portal-bot/runs/:id/reject') @HttpCode(200) @StaffOnly('SUPER_ADMIN') async rejectRun(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { note?: string }) { const note = typeof body?.note === 'string' ? body.note : undefined; return (await this.fkMap.get(id)).kind === 'FLIPKART_NEW_LISTING' ? this.fkListing.reject(u, id, note) : this.fkMap.reject(u, id, note); }
  @Post('portal-bot/runs/:id/answers') @HttpCode(200) @StaffOnly('SUPER_ADMIN', 'OPERATIONS_MANAGER') answerRun(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { answers?: unknown }) { return this.fkListing.staffAnswer(u, id, body?.answers); }

  /** Main database, copies, backups and how much of the free limits is used. */
  @Get('database') @StaffOnly('SUPER_ADMIN') database() { return this.chain.status(); }

  /** Bot browser minutes per client and task for a month. */
  @Get('portal-bot/time') @StaffOnly('SUPER_ADMIN') botTime(@Query('month') month?: string) { return this.bot.botTime(month); }

  /** Amazon SP-API connection check with the test seller (super admin). */
  @Post('amazon/test') @HttpCode(200) @StaffOnly('SUPER_ADMIN') amazonTest() { return this.spapi.testConnection(); }

  /** Manager quality check (eval set) on the server's own API key. Super admin only. */
  @Post('agent-evals') @StaffOnly('SUPER_ADMIN') startEvals(@CurrentUser() u: AuthUser) { return this.evals.start(u); }
  @Get('agent-evals') listEvals() { return this.evals.list(); }
  @Get('agent-evals/:id') getEval(@Param('id') id: string) { return this.evals.get(id); }

  /** Manager-agent spend per client for a month (estimate from tokens). */
  @Get('agent-usage') agentUsage(@Query('month') month?: string) { return this.agent.usage(month); }

  @Get('clients') clients() { return this.chat.clients(); }
  @Get('staff') staff() { return this.chat.staff(); }

  /** Preview only: delete a test client and all its data (type the email twice). */
  @Post('test-clients/delete-test-runs') @HttpCode(200) @StaffOnly('SUPER_ADMIN') deleteTestRuns(@CurrentUser() u: AuthUser, @Body() body: unknown) { return this.purge.purgeTestRuns(u, body); }
  @Post('test-clients/delete-org') @HttpCode(200) @StaffOnly('SUPER_ADMIN') deleteTestOrg(@CurrentUser() u: AuthUser, @Body() body: unknown) { return this.purge.purgeOrg(u, body); }
  @Post('test-clients/delete') @HttpCode(200) @StaffOnly('SUPER_ADMIN') deleteTestClient(@CurrentUser() u: AuthUser, @Body() body: unknown) { return this.purge.purge(u, body); }
  @Post('clients/:orgId/managers') assign(@CurrentUser() u: AuthUser, @Param('orgId') orgId: string, @Body() body: unknown) { return this.chat.assignManager(u, orgId, body); }
}
