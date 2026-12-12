CREATE TABLE "LabelAutoSetting" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "time" TEXT NOT NULL DEFAULT '11:00',
    "layout" TEXT NOT NULL DEFAULT 'A4_4UP',
    "mode" TEXT NOT NULL DEFAULT 'AUTO',
    "includeInvoices" BOOLEAN NOT NULL DEFAULT false,
    "markRtd" BOOLEAN NOT NULL DEFAULT false,
    "rtdConsentAt" TIMESTAMP(3),
    "rtdConsentById" TEXT,
    "updatedById" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LabelAutoSetting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LabelAutoSetting_organizationId_key" ON "LabelAutoSetting"("organizationId");
CREATE TABLE "LabelAutoRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "step" TEXT NOT NULL DEFAULT 'ACCEPT',
    "status" TEXT NOT NULL DEFAULT 'WAITING',
    "dry" BOOLEAN NOT NULL DEFAULT false,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "nextAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted" INTEGER NOT NULL DEFAULT 0,
    "labeled" TEXT[],
    "rtd" TEXT[],
    "missing" TEXT[],
    "pdfKeys" TEXT[],
    "cropJobIds" TEXT[],
    "log" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LabelAutoRun_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LabelAutoRun_organizationId_day_dry_key" ON "LabelAutoRun"("organizationId", "day", "dry");
CREATE INDEX "LabelAutoRun_status_nextAt_idx" ON "LabelAutoRun"("status", "nextAt");
