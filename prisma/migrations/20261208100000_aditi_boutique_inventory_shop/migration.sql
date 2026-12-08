-- 8 Dec 2026 (owner: "keep Aditi Boutique, don't delete anyone, just fix"). A data fix, one row.
--
-- The POS shop boutique-test-aditigmailcom-c822afbf is Inventory's shop "aditi-boutique" (confirmed by the Inventory
-- session from its live data: Boutique tenant test-aditigmailcom_c822afbf, POS on, its switch key active). POS had
-- recorded its Inventory shop under the POS id instead, so the wrong-shop guard refused the right key every 30 s and
-- stopped its sales ("SHOP_CHANGED"), and Inventory's key doctor could not find the shop to send it a new key.
--
-- Only that one link, only while it still has the old name, and only if no other POS shop already claims
-- aditi-boutique. The "stopped: key for another shop" block it caused is lifted so its waiting sales go. The shop's
-- own platform id (shop_settings, which CRM goes by) is left as it is. Anywhere else this changes nothing.
UPDATE "inventory_links"
SET "platform_client_id" = 'aditi-boutique',
    "blocked_sequence"   = CASE WHEN "blocked_code" = 'SHOP_CHANGED' THEN NULL ELSE "blocked_sequence" END,
    "blocked_message"    = CASE WHEN "blocked_code" = 'SHOP_CHANGED' THEN NULL ELSE "blocked_message" END,
    "blocked_code"       = CASE WHEN "blocked_code" = 'SHOP_CHANGED' THEN NULL ELSE "blocked_code" END
WHERE "client_id" = 'boutique-test-aditigmailcom-c822afbf'
  AND "platform_client_id" = 'boutique-test-aditigmailcom-c822afbf'
  AND NOT EXISTS (
    SELECT 1 FROM "inventory_links" o
    WHERE o."platform_client_id" = 'aditi-boutique' AND o."client_id" <> 'boutique-test-aditigmailcom-c822afbf'
  );
