CREATE TABLE "OwnerMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'chat',
    "authorId" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OwnerMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OwnerMessage_organizationId_createdAt_idx" ON "OwnerMessage"("organizationId", "createdAt");
