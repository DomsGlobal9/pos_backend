-- Send the bill on WhatsApp by itself after a sale (20 Dec, owner). On by default; the owner may turn it off.
ALTER TABLE "shop_settings" ADD COLUMN IF NOT EXISTS "auto_send_bill" BOOLEAN NOT NULL DEFAULT true;
