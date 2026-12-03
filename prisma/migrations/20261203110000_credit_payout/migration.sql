-- Store credit paid out in money at the till (3 Dec): a note, and a once-only key.
ALTER TABLE "store_credit_entries" ADD COLUMN "note" TEXT;
ALTER TABLE "store_credit_entries" ADD COLUMN "once_key" TEXT;
CREATE UNIQUE INDEX "store_credit_entries_once_key_key" ON "store_credit_entries"("once_key");
