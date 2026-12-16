-- 16 Dec (owner: "fix gst and all"). Readymade garments: 5% GST if one piece is Rs 2,500 or less before GST, 18% above
-- (from 22 Sep 2025), worked out AFTER discounts. Inventory sends the rule with each stitched item (taxRule); the till
-- keeps it here and applies it to each piece on the bill. The line keeps the note it printed.
ALTER TABLE "items" ADD COLUMN "tax_slabbed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "items" ADD COLUMN "tax_low_rate" INTEGER;
ALTER TABLE "items" ADD COLUMN "tax_high_rate" INTEGER;
ALTER TABLE "items" ADD COLUMN "tax_threshold_paise" INTEGER;
ALTER TABLE "sale_lines" ADD COLUMN "tax_note" TEXT;
