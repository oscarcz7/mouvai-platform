-- WS1/S3: contadores de rate limit compartidos entre instancias (tabla global, sin datos personales).
CREATE TABLE "rate_limit_buckets" (
  "key" TEXT NOT NULL,
  "count" INTEGER NOT NULL DEFAULT 0,
  "reset_at" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "rate_limit_buckets_pkey" PRIMARY KEY ("key")
);
CREATE INDEX "rate_limit_buckets_reset_at_idx" ON "rate_limit_buckets"("reset_at");
GRANT SELECT, INSERT, UPDATE, DELETE ON "rate_limit_buckets" TO mouvai_app;
