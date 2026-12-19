UPDATE staff SET telegram_id = 4503599627370501, name = '{"uk":"Міра Демо","en":"Mira Demo"}'
WHERE id = '00000000-0000-4000-8000-000000000001';

-- Category IDs represent nails (21), brows (22), and lashes (23).
UPDATE service SET category_id = '00000000-0000-4000-8000-000000000021' WHERE sort_order IN (1, 2);
UPDATE service SET category_id = '00000000-0000-4000-8000-000000000022' WHERE sort_order = 3;
INSERT INTO service (id, category_id, name, description, duration_min, buffer_min, price_amount, sort_order, deposit_type, deposit_value)
VALUES
('00000000-0000-4000-8000-000000000014','00000000-0000-4000-8000-000000000021','{"uk":"Педикюр","en":"Pedicure"}','{"uk":"Догляд за стопами","en":"Foot and nail care"}',60,10,90000,4,'none',0),
('00000000-0000-4000-8000-000000000015','00000000-0000-4000-8000-000000000022','{"uk":"Фарбування брів","en":"Brow tint"}','{"uk":"Тонування брів","en":"Colour and definition"}',30,5,48000,5,'none',0),
('00000000-0000-4000-8000-000000000016','00000000-0000-4000-8000-000000000023','{"uk":"Ламінування вій","en":"Lash lift"}','{"uk":"Підкручування вій","en":"Lift and curl"}',60,10,120000,6,'fixed',30000);

INSERT INTO staff_service (staff_id, service_id)
SELECT m.id, s.id FROM staff m CROSS JOIN service s
WHERE (m.priority = 1 AND s.sort_order = 4) OR (m.priority = 2 AND s.sort_order IN (5, 6));

UPDATE settings SET deposit_requisites = 'DEMO ONLY / Лише демо (без переказу)';

WITH week AS (
  SELECT date_trunc('week', now() AT TIME ZONE 'Europe/Kyiv')::date AS monday
)
INSERT INTO time_off (staff_id, start_at, end_at, reason)
SELECT '00000000-0000-4000-8000-000000000001'::uuid,
  (monday + 9 + time '10:00') AT TIME ZONE 'Europe/Kyiv',
  (monday + 9 + time '12:00') AT TIME ZONE 'Europe/Kyiv', 'Демо · Особистий час'
FROM week UNION ALL
SELECT '00000000-0000-4000-8000-000000000002'::uuid,
  (monday + 14 + time '00:00') AT TIME ZONE 'Europe/Berlin',
  (monday + 19 + time '00:00') AT TIME ZONE 'Europe/Berlin', 'Демо · Відпустка'
FROM week;

-- NANP 555-0100…0199 is reserved for fictional use. Synthetic Telegram IDs use bit 53.
INSERT INTO client (id, telegram_id, name, phone, language, timezone, consent_at, no_show_count)
SELECT ('00000000-0000-4000-8000-00000000010' || n)::uuid,
  CASE WHEN n <= 3 THEN 4503599627370600 + n END,
  (ARRAY['Нова Демо','Сола Демо','Астра Демо','Vela Demo','Lyra Demo','Echo Demo'])[n],
  '+1202555010' || n, CASE WHEN n % 2 = 0 THEN 'en' ELSE 'uk' END,
  CASE WHEN n % 2 = 0 THEN 'Europe/Berlin' ELSE 'Europe/Kyiv' END,
  CASE WHEN n <= 3 THEN now() - interval '14 days' END, CASE WHEN n = 2 THEN 1 ELSE 0 END
FROM generate_series(1, 6) n;

WITH week AS (
  SELECT date_trunc('week', now() AT TIME ZONE 'Europe/Kyiv')::date AS monday
), visits(n, master, customer, service_order, day, hour, status, channel, deposit_status) AS (
  VALUES
    ( 1, 1, 1, 1, -7, 10, 'completed',           'miniapp',   'none'),
    ( 2, 1, 2, 2, -6, 11, 'no_show',             'miniapp',   'none'),
    ( 3, 2, 3, 3, -5, 12, 'cancelled_by_client', 'miniapp',   'none'),
    ( 4, 2, 2, 5, -4, 14, 'cancelled_by_staff',  'miniapp',   'none'),
    ( 5, 2, 1, 6, -3, 15, 'expired',            'miniapp',   'failed'),
    ( 6, 1, 4, 4, -2, 10, 'completed',           'instagram', 'none'),
    ( 7, 1, 1, 1,  7, 10, 'confirmed',          'miniapp',   'none'),
    ( 8, 2, 3, 3,  8, 10, 'pending',            'miniapp',   'none'),
    ( 9, 2, 2, 6,  9, 14, 'held',               'miniapp',   'pending'),
    (10, 1, 5, 4, 10, 11, 'confirmed',          'phone',     'none'),
    (11, 2, 6, 5, 11, 15, 'confirmed',          'walk_in',   'none'),
    (12, 2, 3, 6, 12, 10, 'confirmed',          'miniapp',   'confirmed')
), planned AS (
  SELECT ('00000000-0000-4000-8000-0000000002' || lpad(v.n::text, 2, '0'))::uuid AS id,
    m.id AS staff_id, ('00000000-0000-4000-8000-00000000010' || v.customer)::uuid AS client_id,
    (w.monday + v.day + make_time(v.hour, 0, 0)) AT TIME ZONE m.timezone AS start_at,
    s.id AS service_id, s.name, s.duration_min, s.buffer_min, s.price_amount, s.deposit_value,
    v.status, v.channel, v.deposit_status
  FROM visits v JOIN staff m ON m.priority = v.master JOIN service s ON s.sort_order = v.service_order CROSS JOIN week w
), inserted AS (
  INSERT INTO appointment (id, staff_id, client_id, start_at, end_at, buffer_min, occupied_end,
    status, source, channel, price_total, currency, deposit_required, payment_status, hold_expires_at,
    created_at, updated_at, status_changed_at)
  SELECT id, staff_id, client_id, start_at, start_at + make_interval(mins => duration_min), buffer_min,
    start_at + make_interval(mins => duration_min + buffer_min), status,
    CASE WHEN channel = 'miniapp' THEN 'miniapp' ELSE 'manual' END, channel,
    price_amount, 'UAH', deposit_value, deposit_status,
    CASE WHEN status = 'held' THEN now() + interval '15 minutes' END,
    least(now(), start_at - interval '1 day'), least(now(), start_at), least(now(), start_at)
  FROM planned RETURNING id
)
INSERT INTO appointment_service (appointment_id, service_id, name_snapshot, duration_snapshot, price_snapshot, position)
SELECT p.id, p.service_id, p.name, p.duration_min, p.price_amount, 0 FROM planned p JOIN inserted USING (id);

INSERT INTO payment (appointment_id, amount, currency, status, created_at, updated_at)
SELECT id, deposit_required, currency, payment_status, created_at, updated_at
FROM appointment WHERE deposit_required > 0;

INSERT INTO reminder (appointment_id, send_at)
SELECT a.id, a.start_at - make_interval(mins => offset_min)
FROM appointment a CROSS JOIN settings CROSS JOIN unnest(reminder_offsets_min) offset_min
WHERE a.status IN ('held', 'pending', 'confirmed')
  AND a.start_at - make_interval(mins => offset_min) > now();

INSERT INTO sync_outbox (entity, entity_id, op)
SELECT 'appointment', id, 'seed' FROM appointment;
