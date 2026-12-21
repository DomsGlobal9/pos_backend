-- 21 Dec 2026: people erased before this fix. Their name, number, GSTIN and address were still in the messages the till had
-- already sent to CRM, and their number in Inventory's "erased" notices already acted on. The rows stay, the person comes
-- off them. Only customers who are erased: anybody in use, or brought back, is left as they are. Safe to run again.
UPDATE "crm_outbox" o
   SET "payload" = o."payload" || '{"name": null, "phone": null, "gstNumber": null, "addresses": []}'::jsonb
  FROM "customers" c
 WHERE c."id" = o."payload"->>'customerId'
   AND c."client_id" = o."client_id"
   AND c."deleted_at" IS NOT NULL
   AND c."phone" = 'erased:' || c."id"
   AND o."kind" = 'customer.upserted'
   AND o."payload"->>'phone' IS NOT NULL;

UPDATE "inventory_inbound"
   SET "payload" = "payload" || '{"phone": null}'::jsonb
 WHERE "kind" = 'customer.erased'
   AND "processed_at" IS NOT NULL
   AND coalesce("outcome", '') NOT LIKE 'FAILED%'
   AND "payload"->>'phone' IS NOT NULL;
