CREATE TABLE "MarketplaceTicketSeen" (
  "runId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "messages" INTEGER NOT NULL,
  "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceTicketSeen_pkey" PRIMARY KEY ("runId", "userId")
);
ALTER TABLE "MarketplaceTicketSeen" ADD CONSTRAINT "MarketplaceTicketSeen_runId_fkey" FOREIGN KEY ("runId") REFERENCES "PortalRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
