-- 21 Dec 2026 (owner: yes, in the POS chat). A data fix, one customer of one shop.
--
-- At 07:07 UTC a customer Merge in ScaleEzy CRM wrongly sent the till customer.removed, erased, for the customer it had
-- just kept, and the till erased its copy a4e9b134... CRM's own fault is fixed (e825624). Inventory still has the person.
--
-- The till has a second, older copy, 43b8eeea..., erased on 18 Dec when that customer really was deleted in Inventory.
-- It stays erased. Only the newer copy comes back, and only if ALL of this is true:
--   it was made after that 18 Dec delete, erased today, and not joined into anybody;
--   the older copy is erased, and the till has read past that delete in Inventory's list (or it could erase again);
--   exactly the seven bills Inventory has for this person are on it, and no others;
--   the till still has the phone it last sent CRM for it, and no other customer of the shop has that phone now.
-- Anything else: nothing is changed, and the shop's Activity says why. The phone and the name are taken from the till's
-- own data, never written here. The row as it was is kept in the Activity entry, so this can be undone.
--
-- The link to CRM's person goes in with it: without one, the linking job would send CRM this customer by itself. No
-- balance is written (points and store credit are Inventory's), and no offers consent. Never fails a deploy: on any other
-- database there is no such customer and it does nothing.
DO $$
DECLARE
  live_id  CONSTANT text := 'a4e9b134-689a-43e8-8bfb-dde6ec95768f';
  old_id   CONSTANT text := '43b8eeea-f4bc-4cb5-859f-bc96bfb7594d';
  crm_id   CONSTANT text := '8d654aa4-687e-4829-878f-dec0647fe971';
  bills    CONSTANT text[] := ARRAY['INV/2026-27/0014','INV/2026-27/0015','INV/2026-27/0016','INV/2026-27/0018','INV/2026-27/0019','INV/2026-27/0020','INV/2026-27/0021'];
  deleted_then CONSTANT timestamp := '2026-12-18 11:45:18.083';
  c        customers%ROWTYPE;
  o        customers%ROWTYPE;
  utc_now  timestamp := (now() AT TIME ZONE 'utc');
  was      jsonb;
  phone_was text;
  name_was  text;
  cursor_at text;
  mine     int;
  listed   int;
  total    bigint;
  no_go    text[] := '{}';
BEGIN
  PERFORM set_config('lock_timeout', '10s', true);
  SELECT * INTO c FROM customers WHERE id = live_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  BEGIN
    SELECT * INTO o FROM customers WHERE id = old_id AND client_id = c.client_id;
    SELECT count(*), count(*) FILTER (WHERE invoice_no = ANY (bills)), coalesce(sum(total_paise), 0) INTO mine, listed, total
      FROM sales WHERE client_id = c.client_id AND customer_id = live_id;
    SELECT erasure_cursor INTO cursor_at FROM inventory_links WHERE client_id = c.client_id;
    SELECT payload->>'phone', nullif(btrim(payload->>'name'), '') INTO phone_was, name_was
      FROM crm_outbox WHERE client_id = c.client_id AND kind = 'customer.upserted' AND payload->>'customerId' = live_id
      ORDER BY occurred_at DESC LIMIT 1;

    IF c.deleted_at IS NULL THEN no_go := no_go || 'the record is not erased'::text;
    ELSIF c.deleted_at < '2026-12-21 07:00' OR c.phone <> 'erased:' || live_id THEN no_go := no_go || 'it was not erased by today''s event'::text; END IF;
    IF c.merged_into_id IS NOT NULL THEN no_go := no_go || 'it is joined into another customer'::text; END IF;
    IF c.created_at <= deleted_then THEN no_go := no_go || 'it is older than the 18 Dec delete'::text; END IF;
    IF o.id IS NULL OR o.deleted_at IS NULL OR o.phone <> 'erased:' || old_id THEN no_go := no_go || 'the older record is not erased'::text; END IF;
    IF EXISTS (SELECT 1 FROM sales WHERE client_id = c.client_id AND customer_id = old_id AND invoice_no = ANY (bills)) THEN no_go := no_go || 'some of the seven bills are on the older record'::text; END IF;
    IF mine <> 7 OR listed <> 7 THEN no_go := no_go || format('%s bills are on it, %s of the seven', mine, listed); END IF;
    IF cursor_at IS NULL OR cursor_at !~ '^\d+$' OR cursor_at::numeric < 1 THEN no_go := no_go || 'Inventory''s delete list has not been read past 18 Dec'::text; END IF;
    IF phone_was IS NULL OR phone_was !~ '^\+\d{10,15}$' THEN no_go := no_go || 'its phone is not known here'::text;
    ELSIF EXISTS (SELECT 1 FROM customers WHERE client_id = c.client_id AND phone = phone_was) THEN no_go := no_go || 'another customer has this phone now'::text; END IF;

    was := jsonb_build_object(
      'customer', to_jsonb(c),
      'crmLink', (SELECT to_jsonb(l) FROM crm_customer_links l WHERE l.customer_id = live_id),
      'crmEventsToday', (SELECT jsonb_agg(jsonb_build_object('kind', e.kind, 'outcome', e.outcome, 'at', e.received_at) ORDER BY e.received_at)
                           FROM crm_inbound_events e WHERE e.outcome LIKE '%' || c.client_id || '%' AND e.received_at >= '2026-12-21 07:00'));

    IF cardinality(no_go) > 0 THEN
      INSERT INTO audit_logs (id, client_id, actor_name, action, subject, detail, created_at)
      VALUES (gen_random_uuid()::text, c.client_id, 'ScaleEzy', 'customer.restore_stopped', live_id,
              jsonb_build_object('reason', 'Nothing was changed: ' || array_to_string(no_go, '; '), 'before', was), utc_now);
      RETURN;
    END IF;

    UPDATE customers SET phone = phone_was, name = name_was, deleted_at = NULL, updated_at = utc_now WHERE id = live_id;
    INSERT INTO crm_customer_links (customer_id, client_id, crm_customer_id, linked_at)
    VALUES (live_id, c.client_id, crm_id, utc_now)
    ON CONFLICT (customer_id) DO UPDATE SET crm_customer_id = crm_id, linked_at = utc_now, last_problem = NULL;
    INSERT INTO audit_logs (id, client_id, actor_name, action, subject, detail, created_at)
    VALUES (gen_random_uuid()::text, c.client_id, 'ScaleEzy', 'customer.restored', live_id,
            jsonb_build_object('reason', format('Erased by mistake after a merge in CRM. Back with %s bills, Rs %s in all', mine, to_char(total / 100.0, 'FM999999990.00')), 'before', was), utc_now);
  EXCEPTION WHEN OTHERS THEN
    -- Everything in this inner block is undone; the server must still start.
    INSERT INTO audit_logs (id, client_id, actor_name, action, subject, detail, created_at)
    VALUES (gen_random_uuid()::text, c.client_id, 'ScaleEzy', 'customer.restore_stopped', live_id,
            jsonb_build_object('reason', 'Nothing was changed: ' || SQLERRM), utc_now);
  END;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'customer restore skipped: %', SQLERRM;
END $$;
