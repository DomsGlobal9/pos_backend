-- What a gift voucher has left after a payment, from Inventory's hold reply (21 Dec). Printed on the receipt.
ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "voucher_left_paise" INTEGER;
