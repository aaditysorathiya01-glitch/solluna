import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { config } from './common/config';
import { PrismaService } from './common/prisma.service';
import { AuditService } from './common/audit.service';
import { AuthGuard } from './auth/auth.guard';
import { AuthService } from './auth/auth.service';
import { AccountController, AdminUsersController, AuthController } from './auth/auth.controller';
import { TicketsService } from './support/tickets.service';
import { OpsTicketsController, TicketsController } from './support/tickets.controller';
import { CatalogService } from './catalog/catalog.service';
import { CatalogController, OpsCatalogController } from './catalog/catalog.controller';
import { FulfilmentService } from './fulfilment/fulfilment.service';
import { FulfilmentController, OpsFulfilmentController } from './fulfilment/fulfilment.controller';
import { StockController, OpsStockController } from './stock/stock.controller';
import { LabelAutoController, OpsLabelAutoController } from './labels/label-auto.controller';
import { LabelAutoService } from './labels/label-auto.service';
import { StockService } from './stock/stock.service';
import { MissingReturnsController, MissingReturnsService, OpsMissingReturnsController } from './stock/missing-returns.service';
import { FlipkartFastListingService } from './portal/flipkart-fast-listing.service';
import { FlipkartStockFileController, FlipkartStockFileService } from './portal/flipkart-stock-file.service';
import { FlipkartStockZeroController, FlipkartStockZeroService, OpsFlipkartStockZeroController } from './portal/flipkart-stock-zero.service';
import { SpfService } from './spf/spf.service';
import { OpsSpfController, SpfController } from './spf/spf.controller';
import { HomeService } from './home/home.service';
import { HomeController, OpsHomeController } from './home/home.controller';
import { ListingHealthService } from './portal/listing-health.service';
import { OpsPriceCheckController, PriceCheckController, PriceCheckService } from './reports/price-check.service';
import { OpsPaymentCheckController, PaymentCheckController, PaymentCheckService } from './reports/payment-check.service';
import { CompetitorPricesController, CompetitorPricesService, OpsCompetitorPricesController } from './portal/competitor-prices.service';
import { FlipkartOffersService, OffersCheckController, OpsOffersCheckController } from './portal/flipkart-offers.service';
import { AdsCheckController, AdsHealthService, OpsAdsCheckController } from './portal/ads-health.service';
import { FlipkartAdsPlanService } from './portal/flipkart-ads-plan.service';
import { FlipkartAdsExploreService } from './portal/flipkart-ads-explore.service';
import { ListingHealthController, OpsListingHealthController } from './portal/listing-health.controller';
import { FlipkartKeywordsService } from './portal/flipkart-keywords.service';
import { AdminService } from './admin/admin.service';
import { AdminController, AdminPaymentsController, PublicController } from './admin/admin.controller';
import { RazorpayClient } from './billing/razorpay.client';
import { BillingService } from './billing/billing.service';
import { BillingController } from './billing/billing.controller';
import { SkillsService } from './features/skills.service';
import { EntitlementsService } from './features/entitlements.service';
import { FeaturesController } from './features/features.controller';
import { DispatcherService } from './connectors/dispatcher.service';
import { NotificationsController } from './connectors/notifications.controller';
import { OrchestratorService } from './orchestrator/orchestrator.service';
import { ApprovalsController, OpsController, RequestsController } from './orchestrator/orchestrator.controller';
import { HealthController } from './health.controller';
import { AccessService } from './common/access.service';
import { ChainService } from './chain/chain.service';
import { StorageService } from './documents/storage.service';
import { FlipkartListingFileService } from './portal/flipkart-listing-file.service';
import { FlipkartPageViewService } from './portal/flipkart-page-view.service';
import { FlipkartAdsService } from './portal/flipkart-ads.service';
import { DocumentsService } from './documents/documents.service';
import { DocumentsController } from './documents/documents.controller';
import { ChatService } from './chat/chat.service';
import { ReportsService } from './reports/reports.service';
import { ReportCycleService } from './reports/report-cycle.service';
import { PlImportService } from './reports/pl-import.service';
import { SpApiService } from './connectors/spapi.service';
import { MarketplaceApiService } from './connectors/marketplace-api.service';
import { OpsMailService } from './ops-mail/ops-mail.service';
import { LaunchCheckController, LaunchCheckService } from './admin/launch-check.service';
import { TestClientPurgeService } from './admin/test-client-purge.service';
import { PortalBotService } from './portal/portal-bot.service';
import { OrdersPlService } from './reports/orders-pl.service';
import { CaFilesService } from './reports/ca-files.service';
import { FlipkartReportsService } from './portal/flipkart-reports.service';
import { AmazonReportsService } from './portal/amazon-reports.service';
import { FlipkartListingService } from './portal/flipkart-listing.service';
import { FlipkartBrandApprovalService } from './portal/flipkart-brand-approval.service';
import { FlipkartTicketService } from './portal/flipkart-ticket.service';
import { AmazonTicketService } from './portal/amazon-ticket.service';
import { FlipkartMappingService } from './portal/flipkart-mapping.service';
import { OpsMailController, OpsMailInboundController } from './ops-mail/ops-mail.controller';
import { ManagerAgentService } from './chat/manager-agent.service';
import { AgentEvalsService } from './chat/agent-evals.service';
import { PipelineService } from './chat/pipeline.service';
import { ClientReportsController, OpsDocumentsCaController, OpsReportsController } from './reports/reports.controller';
import { AdminClientsController, ChatController, OpsChatController } from './chat/chat.controller';
import { LabelCropsController } from './labels/label-crops.controller';
import { CatalogFormsController } from './catalog-forms/catalog-forms.controller';
import { CatalogFormsService } from './catalog-forms/catalog-forms.service';
import { ProductLookupService } from './catalog-forms/product-lookup.service';
import { LabelCropsService } from './labels/label-crops.service';

@Module({
  imports: [
    JwtModule.register({ global: true, secret: config.jwtSecret, signOptions: { expiresIn: config.jwtTtl as never } }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: Number(process.env.RATE_LIMIT_PER_MIN ?? 120) }]),
  ],
  controllers: [CompetitorPricesController, OpsCompetitorPricesController, LaunchCheckController, FlipkartStockFileController, FlipkartStockZeroController, OpsFlipkartStockZeroController, HomeController, OpsHomeController, SpfController, OpsSpfController, ListingHealthController, OpsListingHealthController, AdsCheckController, OpsAdsCheckController, OffersCheckController, OpsOffersCheckController, MissingReturnsController, OpsMissingReturnsController, PaymentCheckController, OpsPaymentCheckController, PriceCheckController, OpsPriceCheckController, StockController, OpsStockController, LabelAutoController, OpsLabelAutoController, HealthController, AuthController, AccountController, AdminUsersController, PublicController, AdminController, AdminPaymentsController, TicketsController, OpsTicketsController, CatalogController, OpsCatalogController, FulfilmentController, OpsFulfilmentController, BillingController, FeaturesController, NotificationsController, RequestsController, ApprovalsController, OpsController, DocumentsController, ChatController, OpsChatController, AdminClientsController, ClientReportsController, OpsReportsController, OpsDocumentsCaController, LabelCropsController, CatalogFormsController, OpsMailInboundController, OpsMailController],
  providers: [
    CompetitorPricesService, LaunchCheckService, HomeService, PrismaService, ChainService, AuditService, AuthService, RazorpayClient, BillingService, SkillsService, EntitlementsService, DispatcherService, OrchestratorService, AccessService, StorageService, DocumentsService, ChatService, ManagerAgentService, AgentEvalsService, PipelineService, ReportsService, ReportCycleService, PlImportService, SpApiService, MarketplaceApiService, OpsMailService, TestClientPurgeService, PortalBotService, FlipkartMappingService, OrdersPlService, FlipkartReportsService, AmazonReportsService, CaFilesService, FlipkartListingService, FlipkartBrandApprovalService, FlipkartTicketService, FlipkartListingFileService, FlipkartPageViewService, FlipkartAdsService, StockService, SpfService, ListingHealthService, AdsHealthService, FlipkartOffersService, PaymentCheckService, PriceCheckService, MissingReturnsService, FlipkartAdsPlanService, FlipkartAdsExploreService, FlipkartStockZeroService, FlipkartStockFileService, FlipkartFastListingService, FlipkartKeywordsService, AmazonTicketService, TicketsService, CatalogService, FulfilmentService, AdminService, LabelCropsService, LabelAutoService, CatalogFormsService, ProductLookupService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}
