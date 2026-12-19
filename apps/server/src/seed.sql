INSERT INTO business (id,name,description,timezone,currency,default_language,enabled_languages)
VALUES (1,'Demo Beauty Studio','Демо · Demo','Europe/Kyiv','UAH','uk','{uk,en}') ON CONFLICT DO NOTHING;
INSERT INTO settings (business_id) VALUES (1) ON CONFLICT DO NOTHING;
INSERT INTO staff (id,name,timezone,priority) VALUES
('00000000-0000-4000-8000-000000000001','{"uk":"Міра","en":"Mira"}','Europe/Kyiv',1),
('00000000-0000-4000-8000-000000000002','{"uk":"Ліна","en":"Lina"}','Europe/Kyiv',2)
ON CONFLICT DO NOTHING;
INSERT INTO service (id,name,description,duration_min,buffer_min,price_amount,sort_order) VALUES
('00000000-0000-4000-8000-000000000011','{"uk":"Манікюр","en":"Manicure"}','{"uk":"Догляд за руками й нігтями","en":"Hand and nail care"}',45,10,65000,1),
('00000000-0000-4000-8000-000000000012','{"uk":"Покриття гель-лаком","en":"Gel polish"}','{"uk":"Однотонне стійке покриття","en":"Single-colour gel finish"}',30,15,40000,2),
('00000000-0000-4000-8000-000000000013','{"uk":"Корекція брів","en":"Brow shaping"}','{"uk":"Моделювання форми брів","en":"Brow definition and shaping"}',20,5,35000,3)
ON CONFLICT DO NOTHING;
INSERT INTO staff_service (staff_id,service_id)
SELECT m.id,s.id FROM staff m CROSS JOIN service s
WHERE m.id IN ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002')
  AND (s.id IN ('00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012')
    OR (m.priority=2 AND s.id='00000000-0000-4000-8000-000000000013')) ON CONFLICT DO NOTHING;
INSERT INTO working_hours (staff_id,weekday,start_time,end_time)
SELECT id,day,opening,closing FROM staff CROSS JOIN generate_series(1,6) day
CROSS JOIN (VALUES (time '09:00',time '13:00'),(time '14:00',time '18:00')) hours(opening,closing)
WHERE id IN ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002') ON CONFLICT DO NOTHING;
