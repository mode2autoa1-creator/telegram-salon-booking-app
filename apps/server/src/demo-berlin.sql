-- Same master in every demo run. Keeping this fixture separate makes the zone explicit.
UPDATE staff
SET timezone = 'Europe/Berlin',
    telegram_id = 4503599627370502,
    name = '{"uk":"Ліна Демо","en":"Lina Demo"}'
WHERE id = '00000000-0000-4000-8000-000000000002';
