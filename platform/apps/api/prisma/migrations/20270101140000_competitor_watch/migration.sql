CREATE TABLE "CompetitorWatch" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "product" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "mine" BOOLEAN NOT NULL DEFAULT false,
  "title" TEXT,
  "history" JSONB NOT NULL DEFAULT '[]',
  "error" TEXT,
  "checkedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CompetitorWatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CompetitorWatch_organizationId_url_key" ON "CompetitorWatch"("organizationId", "url");
