-- 28 Dec 2026: an item's SKU -- the code a shop's old software printed on its stickers. Kept so a scan of an old
-- sticker still finds the piece (owner: on every ScaleEzy app). Plain additions only: a nullable column and an index.
ALTER TABLE "items" ADD COLUMN "sku" TEXT;
CREATE INDEX "items_client_id_sku_idx" ON "items"("client_id", "sku");
