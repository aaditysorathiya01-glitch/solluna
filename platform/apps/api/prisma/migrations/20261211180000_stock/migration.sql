CREATE TABLE "StockItem" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "opening" INTEGER,
    "openingSetAt" TIMESTAMP(3),
    "balance" INTEGER NOT NULL DEFAULT 0,
    "lowAt" INTEGER NOT NULL DEFAULT 5,
    "lastMoveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StockItem_organizationId_item_key" ON "StockItem"("organizationId", "item");
CREATE TABLE "StockMove" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "sku" TEXT NOT NULL DEFAULT '',
    "units" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "note" TEXT,
    "counted" BOOLEAN NOT NULL DEFAULT true,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "StockMove_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StockMove_organizationId_kind_ref_key" ON "StockMove"("organizationId", "kind", "ref");
CREATE INDEX "StockMove_organizationId_at_idx" ON "StockMove"("organizationId", "at");
