-- Demo history: eight weeks of past visits so statistics and the accounting sheet look like a working salon.
-- Deterministic (md5-based), fictional people only (NANP 555-01xx, synthetic Telegram IDs with bit 53).
-- Mix: ~80% completed, ~6% no-show, ~10% cancelled by client, ~4% cancelled by staff; busier in recent weeks.

INSERT INTO client (id, telegram_id, name, phone, language, timezone, consent_at)
SELECT ('00000000-0000-4000-8000-0000000003' || lpad(n::text, 2, '0'))::uuid,
  CASE WHEN n % 2 = 1 THEN 4503599627370600 + n END,
  (ARRAY['Мілана Демо','Орис Демо','Талія Демо','Zora Demo','Ніка Демо','Ivy Demo','Рада Демо',
         'Alma Demo','Дана Демо','Nora Demo','Злата Демо','Elis Demo','Мая Демо','Kira Demo'])[n - 6],
  '+120255501' || lpad((n + 9)::text, 2, '0'),
  CASE WHEN n % 3 = 0 THEN 'en' ELSE 'uk' END,
  CASE WHEN n % 3 = 0 THEN 'Europe/Berlin' ELSE 'Europe/Kyiv' END,
  now() - interval '60 days'
FROM generate_series(7, 20) n;

WITH week AS (
  SELECT date_trunc('week', now() AT TIME ZONE 'Europe/Kyiv')::date AS monday
), cells AS (
  SELECT w.monday + d AS day, d, m.id AS staff_id, m.timezone, m.priority, h.start_time,
    ('x' || substr(md5('a' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_fill,
    ('x' || substr(md5('b' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_service,
    ('x' || substr(md5('c' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_combo,
    ('x' || substr(md5('d' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_status,
    ('x' || substr(md5('e' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_channel,
    ('x' || substr(md5('f' || d || m.priority || h.start_time), 1, 7))::bit(28)::int AS r_client
  FROM week w CROSS JOIN generate_series(-56, -1) d CROSS JOIN staff m
  CROSS JOIN (VALUES (time '10:00'), (time '11:30'), (time '14:00'), (time '15:30')) h(start_time)
  WHERE EXTRACT(dow FROM w.monday + d) <> 0
    AND NOT EXISTS (
      SELECT 1 FROM appointment a
      WHERE a.staff_id = m.id AND (a.start_at AT TIME ZONE m.timezone)::date = w.monday + d)
), picked AS (
  SELECT c.*,
    (ARRAY[1,1,1,2,2,4])[1 + c.r_service % 6] AS svc_m1,
    (ARRAY[1,1,2,3,3,5,6])[1 + c.r_service % 7] AS svc_m2
  FROM cells c
  -- Fill probability grows from 40% (oldest week) to 70% (latest): the business is picking up.
  WHERE c.r_fill % 100 < 40 + (c.d + 56) * 30 / 55
), planned AS (
  SELECT ROW_NUMBER() OVER (ORDER BY p.day, p.priority, p.start_time) AS n, p.*,
    CASE WHEN p.priority = 1 THEN p.svc_m1 ELSE p.svc_m2 END AS first_order,
    CASE WHEN (CASE WHEN p.priority = 1 THEN p.svc_m1 ELSE p.svc_m2 END) = 1 AND p.r_combo % 2 = 0 THEN 2 END AS second_order,
    CASE WHEN p.r_status % 100 < 80 THEN 'completed'
         WHEN p.r_status % 100 < 86 THEN 'no_show'
         WHEN p.r_status % 100 < 96 THEN 'cancelled_by_client'
         ELSE 'cancelled_by_staff' END AS status,
    CASE WHEN p.r_channel % 100 < 58 THEN 'miniapp'
         WHEN p.r_channel % 100 < 76 THEN 'instagram'
         WHEN p.r_channel % 100 < 90 THEN 'phone'
         ELSE 'walk_in' END AS channel,
    1 + p.r_client % 20 AS customer
  FROM picked p
), totals AS (
  SELECT pl.*, s1.id AS s1_id, s1.name AS s1_name, s1.duration_min AS s1_min, s1.price_amount AS s1_price,
    s2.id AS s2_id, s2.name AS s2_name, s2.duration_min AS s2_min, s2.price_amount AS s2_price,
    COALESCE(s2.buffer_min, s1.buffer_min) AS buffer_min,
    s1.duration_min + COALESCE(s2.duration_min, 0) AS total_min,
    s1.price_amount + COALESCE(s2.price_amount, 0) AS total_price,
    CASE WHEN s1.deposit_value > 0 AND pl.status IN ('completed', 'no_show') THEN s1.deposit_value ELSE 0 END AS deposit
  FROM planned pl
  JOIN service s1 ON s1.sort_order = pl.first_order
  LEFT JOIN service s2 ON s2.sort_order = pl.second_order
), inserted AS (
  INSERT INTO appointment (id, staff_id, client_id, start_at, end_at, buffer_min, occupied_end,
    status, source, channel, price_total, currency, deposit_required, payment_status,
    created_at, updated_at, status_changed_at)
  SELECT ('00000000-0000-4000-8000-000000005' || lpad(t.n::text, 3, '0'))::uuid, t.staff_id,
    (CASE WHEN t.customer <= 6 THEN '00000000-0000-4000-8000-00000000010' || t.customer
          ELSE '00000000-0000-4000-8000-0000000003' || lpad((t.customer)::text, 2, '0') END)::uuid,
    (t.day + t.start_time) AT TIME ZONE t.timezone,
    (t.day + t.start_time) AT TIME ZONE t.timezone + make_interval(mins => t.total_min),
    t.buffer_min,
    (t.day + t.start_time) AT TIME ZONE t.timezone + make_interval(mins => t.total_min + t.buffer_min),
    t.status, CASE WHEN t.channel = 'miniapp' THEN 'miniapp' ELSE 'manual' END, t.channel,
    t.total_price, 'UAH', t.deposit, CASE WHEN t.deposit > 0 THEN 'confirmed' ELSE 'none' END,
    (t.day + t.start_time) AT TIME ZONE t.timezone - make_interval(days => 1 + t.r_client % 4),
    CASE WHEN t.status IN ('completed', 'no_show')
         THEN (t.day + t.start_time) AT TIME ZONE t.timezone + make_interval(mins => t.total_min)
         ELSE (t.day + t.start_time) AT TIME ZONE t.timezone - interval '1 day' END,
    CASE WHEN t.status IN ('completed', 'no_show')
         THEN (t.day + t.start_time) AT TIME ZONE t.timezone + make_interval(mins => t.total_min)
         ELSE (t.day + t.start_time) AT TIME ZONE t.timezone - interval '1 day' END
  FROM totals t RETURNING id
), first_segment AS (
  INSERT INTO appointment_service (appointment_id, service_id, name_snapshot, duration_snapshot, price_snapshot, position)
  SELECT ('00000000-0000-4000-8000-000000005' || lpad(t.n::text, 3, '0'))::uuid, t.s1_id, t.s1_name, t.s1_min, t.s1_price, 0
  FROM totals t JOIN inserted i ON i.id = ('00000000-0000-4000-8000-000000005' || lpad(t.n::text, 3, '0'))::uuid
  RETURNING appointment_id
)
INSERT INTO appointment_service (appointment_id, service_id, name_snapshot, duration_snapshot, price_snapshot, position)
SELECT ('00000000-0000-4000-8000-000000005' || lpad(t.n::text, 3, '0'))::uuid, t.s2_id, t.s2_name, t.s2_min, t.s2_price, 1
FROM totals t JOIN first_segment f ON f.appointment_id = ('00000000-0000-4000-8000-000000005' || lpad(t.n::text, 3, '0'))::uuid
WHERE t.s2_id IS NOT NULL;

INSERT INTO payment (appointment_id, amount, currency, status, created_at, updated_at)
SELECT a.id, a.deposit_required, a.currency, a.payment_status, a.created_at, a.updated_at
FROM appointment a
WHERE a.deposit_required > 0
  AND a.id::text LIKE '00000000-0000-4000-8000-000000005%';

UPDATE client c SET no_show_count = (
  SELECT count(*) FROM appointment a WHERE a.client_id = c.id AND a.status = 'no_show');

INSERT INTO sync_outbox (entity, entity_id, op)
SELECT 'appointment', a.id, 'seed' FROM appointment a
WHERE NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.entity = 'appointment' AND o.entity_id = a.id);
