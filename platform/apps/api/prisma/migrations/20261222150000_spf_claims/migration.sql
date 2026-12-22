CREATE TABLE "SpfClaim" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "moveId" TEXT,
    "orderId" TEXT NOT NULL,
    "orderItemId" TEXT NOT NULL,
    "returnId" TEXT NOT NULL DEFAULT '',
    "tracking" TEXT NOT NULL DEFAULT '',
    "sku" TEXT NOT NULL DEFAULT '',
    "item" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL DEFAULT '',
    "issue" TEXT,
    "otherType" TEXT,
    "note" TEXT,
    "pieces" INTEGER NOT NULL DEFAULT 1,
    "units" INTEGER NOT NULL DEFAULT 1,
    "packQty" INTEGER NOT NULL DEFAULT 1,
    "labelDocId" TEXT,
    "photoIds" JSONB,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3),
    "error" TEXT,
    "claimId" TEXT,
    "incidentId" TEXT,
    "approvedPaise" INTEGER,
    "result" TEXT,
    "createdById" TEXT,
    "submittedAt" TIMESTAMP(3),
    "checkedAt" TIMESTAMP(3),
    "flipkartAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SpfClaim_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SpfClaim_moveId_key" ON "SpfClaim"("moveId");
CREATE UNIQUE INDEX "SpfClaim_organizationId_claimId_key" ON "SpfClaim"("organizationId", "claimId");
CREATE INDEX "SpfClaim_organizationId_createdAt_idx" ON "SpfClaim"("organizationId", "createdAt");
CREATE INDEX "SpfClaim_status_idx" ON "SpfClaim"("status");
