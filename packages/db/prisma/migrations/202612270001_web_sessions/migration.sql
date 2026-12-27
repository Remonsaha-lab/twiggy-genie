CREATE TABLE "WebSession" ("id" UUID PRIMARY KEY, "state" JSONB NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, "lease" UUID, "leaseUntil" TIMESTAMP(3));
CREATE INDEX "WebSession_expiresAt_idx" ON "WebSession"("expiresAt");
