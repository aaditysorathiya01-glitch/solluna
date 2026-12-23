ALTER TABLE "StockItem" ADD COLUMN "tipClosedAt" TIMESTAMP(3);
ALTER TABLE "StockItem" ADD COLUMN "tipClosedValue" INTEGER;
ALTER TABLE "StockItem" ADD COLUMN "tipClosedBalance" INTEGER;
CREATE TABLE "StockSetting" (
    "organizationId" TEXT NOT NULL,
    "leadDays" INTEGER NOT NULL DEFAULT 7,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "StockSetting_pkey" PRIMARY KEY ("organizationId")
);
