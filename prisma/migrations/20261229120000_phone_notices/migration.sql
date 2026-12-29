-- 29 Dec 2026: notices on the owner's or manager's phone (ScaleEzy app). Plain additions only: a nullable column and a table.
ALTER TABLE "till_sessions" ADD COLUMN "push_app" TEXT;
CREATE TABLE "phone_notices" (
  "id" TEXT NOT NULL,
  "client_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "about" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'WAITING',
  "send_after" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "phones" INTEGER,
  "last_error" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "done_at" TIMESTAMP(3),
  CONSTRAINT "phone_notices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "phone_notices_client_id_key_key" ON "phone_notices"("client_id", "key");
CREATE INDEX "phone_notices_status_send_after_idx" ON "phone_notices"("status", "send_after");
