-- =====================================================================
-- Следы ошибки 27–28.11.2026. С 1a9ba8a (27.11, 11:40) до f564963 (28.11, 12:12) бот принимал
-- свои же ответы за ответы менеджера. Поэтому могли появиться:
--   а) чаты, где бот замолчал сам (status = manager_takeover);
--   б) копии ответов бота в истории как сообщения менеджера;
--   в) записи «Эталонный ответ менеджера» в знаниях — без подтверждения руководителя.
--      Такие записи добавлялись и после 28.11: из настоящих ответов менеджеров.
--
-- ШАГ 1 только показывает. ШАГ 2 меняет данные: сначала посмотрите результат шага 1,
-- потом снимите комментарии. Точной пометки у ошибки нет, поэтому копия ищется так:
-- сообщение менеджера из Instagram, текст которого целиком есть в ответе бота за ±5 минут.
-- =====================================================================

-- ШАГ 1а. Чаты, где бот, вероятно, замолчал сам. real_replies > 0 — человек там тоже отвечал.
with fake as (
  select distinct m.id, m.session_id
  from messages m
  join messages a on a.session_id = m.session_id and a.sender = 'ai'
   and abs(extract(epoch from a.created_at - m.created_at)) < 300
   and position(m.text in a.text) > 0
  where m.sender = 'manager' and m.external_id is not null and length(m.text) > 0
    and m.created_at >= '2026-11-27 11:40+05' and m.created_at < '2026-11-28 12:30+05'
)
select c.name as company, s.id as session_id, s.client_name, count(f.id) as fake_replies,
       (select count(*) from messages r where r.session_id = s.id and r.sender = 'manager'
          and r.id not in (select id from fake)) as real_replies
from fake f
join chat_sessions s on s.id = f.session_id
join accounts acc on acc.id = s.account_id
join companies c on c.id = acc.company_id
where s.status = 'manager_takeover'
group by c.name, s.id, s.client_name
order by c.name;

-- ШАГ 1б. Записи, попавшие в знания без подтверждения.
-- role_mode = true — у аккаунта заполнена «Роль ИИ», и бот эти записи не читает.
select c.name as company, coalesce(length(a.ai_prompt), 0) > 0 as role_mode, k.id, k.created_at, k.content
from knowledge k
join accounts a on a.id = k.account_id
join companies c on c.id = a.company_id
where k.title = 'Эталонный ответ менеджера'
order by c.name, k.created_at;

-- ШАГ 2. Очистка — после просмотра. Снимите «--» и выполните целиком.
-- begin;
-- create temp table fake_replies on commit drop as
--   select distinct m.id, m.session_id
--   from messages m
--   join messages a on a.session_id = m.session_id and a.sender = 'ai'
--    and abs(extract(epoch from a.created_at - m.created_at)) < 300
--    and position(m.text in a.text) > 0
--   where m.sender = 'manager' and m.external_id is not null and length(m.text) > 0
--     and m.created_at >= '2026-11-27 11:40+05' and m.created_at < '2026-11-28 12:30+05';
-- -- Вернуть ИИ только там, где человек сам не отвечал.
-- update chat_sessions s set status = 'ai_active'
--  where s.status = 'manager_takeover'
--    and s.id in (select session_id from fake_replies)
--    and not exists (select 1 from messages r where r.session_id = s.id and r.sender = 'manager'
--                      and r.id not in (select id from fake_replies));
-- delete from messages where id in (select id from fake_replies);
-- delete from knowledge where title = 'Эталонный ответ менеджера';
-- commit;
