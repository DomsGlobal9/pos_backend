-- What a fabric is (16 Dec), from Inventory's catalogue moreDetails: shown and searched at the till, never printed.
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "details" JSONB;
ALTER TABLE "items" ADD COLUMN IF NOT EXISTS "details_text" TEXT;
