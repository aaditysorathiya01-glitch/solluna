CREATE TABLE "BotSession" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT,
  "task" TEXT NOT NULL,
  "startedAt" TIMESTAMP(3) NOT NULL,
  "endedAt" TIMESTAMP(3),
  "seconds" INTEGER,
  CONSTRAINT "BotSession_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "BotSession_startedAt_idx" ON "BotSession"("startedAt");
