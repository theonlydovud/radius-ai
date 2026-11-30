-- =====================================================================
-- Пауза бота при ответе человека, голос и картинки, обучение, история
-- версий, подключение Claude по OAuth (ТЗ от 27.11.2026)
--
-- Выполнить в Supabase → SQL Editor ДО деплоя backend. Только добавляет новое,
-- ничего не удаляет. Повторный запуск безопасен.
--
-- Функции работают у всех компаний. Выключить любую — у всех или у одной компании — можно
-- в панели владельца (/platform → «Функции» и «Компании»), SQL для этого не нужен.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 0. «История чатов»: новые сверху, обновление без перезагрузки (ТЗ от 30.11.2026).
--    last_message_at — последнее сообщение в чате (клиент, ИИ или человек);
--    updated_at      — любое изменение чата или его сообщений. Обе ставит сама база.
-- ---------------------------------------------------------------------
alter table chat_sessions add column if not exists last_message_at timestamptz;
alter table chat_sessions add column if not exists updated_at timestamptz not null default now();
update chat_sessions s
set last_message_at = coalesce((select max(m.created_at) from messages m where m.session_id = s.id), s.created_at)
where s.last_message_at is null;
alter table chat_sessions alter column last_message_at set default now();
create index if not exists idx_chat_sessions_last_message on chat_sessions (account_id, last_message_at desc);
create index if not exists idx_chat_sessions_updated on chat_sessions (account_id, updated_at);

-- clock_timestamp(), а не now(): now() — время начала транзакции, и два изменения могли бы совпасть.
create or replace function chat_session_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := clock_timestamp();
  return new;
end $$;
drop trigger if exists chat_session_touch on chat_sessions;
create trigger chat_session_touch before update on chat_sessions for each row execute function chat_session_touch();

-- Изменение сообщения (готова расшифровка) обновляет чат, но не поднимает его в списке.
create or replace function chat_session_on_message() returns trigger language plpgsql as $$
begin
  update chat_sessions set last_message_at = greatest(last_message_at, new.created_at) where id = new.session_id;
  return null;
end $$;
drop trigger if exists chat_session_on_message on messages;
create trigger chat_session_on_message after insert or update on messages for each row execute function chat_session_on_message();

-- ---------------------------------------------------------------------
-- 1. Когда ИИ молчит:
--    мягкая пауза — status остаётся ai_active, а pause_until в будущем (человек ответил, ждём N минут);
--                   pause_until в прошлом — ИИ снова работает с этого времени;
--    «Перехватить диалог» — status = manager_takeover, только до кнопки «Вернуть ИИ».
-- ---------------------------------------------------------------------
alter table chat_sessions add column if not exists paused_by text;                -- crm | instagram
alter table chat_sessions add column if not exists paused_name text;              -- кто ответил из CRM
alter table chat_sessions add column if not exists pause_until timestamptz;
alter table chat_sessions add column if not exists resume_check_at timestamptz;   -- когда проверить, ждёт ли клиент ответа
alter table chat_sessions add column if not exists last_human_at timestamptz;
create index if not exists idx_chat_sessions_resume_check on chat_sessions (resume_check_at) where resume_check_at is not null;
alter table chat_sessions add column if not exists pause_notified_at timestamptz; -- когда писали менеджеру «клиент ответил»
alter table chat_sessions add column if not exists learn_after timestamptz;       -- есть новые ответы человека для «Обучения»
alter table chat_sessions add column if not exists learned_at timestamptz;        -- до какого сообщения переписка уже разобрана
create index if not exists idx_chat_sessions_learn_after on chat_sessions (learn_after) where learn_after is not null;

-- Откуда ответил человек (crm | instagram), его имя; вложения сообщения.
alter table messages add column if not exists source text;
alter table messages add column if not exists author text;
alter table messages add column if not exists media jsonb;

-- Всё, что отправили мы сами (бот и CRM). Echo, которого здесь нет, написал человек в Instagram.
-- Строка пишется ДО отправки: echo может прийти раньше ответа Meta с id сообщения.
create table if not exists sent_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references chat_sessions (id) on delete cascade,
  text text not null,
  mid text,
  echoed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_sent_messages_mid on sent_messages (mid);
create index if not exists idx_sent_messages_session on sent_messages (session_id, created_at desc);
alter table sent_messages enable row level security;

-- ---------------------------------------------------------------------
-- 2. Файлы клиентов: закрытое хранилище, ссылки временные, хранение 30 дней.
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public) values ('chat-media', 'chat-media', false) on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 3. Обучение и история версий
-- ---------------------------------------------------------------------
create table if not exists learning_suggestions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id) on delete cascade,
  account_id uuid not null references accounts (id) on delete cascade,
  session_id uuid references chat_sessions (id) on delete set null,
  question text not null,
  answer text not null,
  fact text not null,
  section text,          -- куда добавить: раздел «Роли ИИ» или статья знаний
  conflict_quote text,   -- чему противоречит: точная цитата из текущих знаний
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_learning_company on learning_suggestions (company_id, status, created_at desc);
alter table learning_suggestions enable row level security;

-- snapshot — полное состояние ДО изменения: { prompt, rules, knowledge }.
create table if not exists ai_versions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references accounts (id) on delete cascade,
  author text not null,
  source text not null check (source in ('cabinet', 'claude', 'learning', 'rollback')),
  note text,
  snapshot jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_ai_versions_account on ai_versions (account_id, created_at desc);
alter table ai_versions enable row level security;

-- ---------------------------------------------------------------------
-- 4. Подключение Claude (OAuth 2.1). Токены и коды — только хешем.
-- ---------------------------------------------------------------------
create table if not exists mcp_codes (
  code_hash text primary key,
  client_id text not null,
  client_name text not null,
  redirect_uri text not null,
  code_challenge text not null,
  company_id uuid not null references companies (id) on delete cascade,
  user_id text not null,
  user_name text not null,
  expires_at timestamptz not null
);
alter table mcp_codes enable row level security;

create table if not exists mcp_connections (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id) on delete cascade,
  user_id text not null,        -- app_users.id или platform:<telegram id>
  user_name text not null,
  client_id text not null,
  client_name text not null,
  access_hash text not null unique,
  access_expires_at timestamptz not null,
  refresh_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists idx_mcp_connections_company on mcp_connections (company_id) where revoked_at is null;
alter table mcp_connections enable row level security;

create table if not exists mcp_log (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies (id) on delete cascade,
  connection_id uuid references mcp_connections (id) on delete set null,
  user_name text not null,
  tool text not null,
  ok boolean not null,
  change text,
  created_at timestamptz not null default now()
);
create index if not exists idx_mcp_log_company on mcp_log (company_id, created_at desc);
alter table mcp_log enable row level security;

-- Лимит 60 запросов в минуту на кабинет: копий функции на Vercel несколько, поэтому счёт — в базе.
create table if not exists mcp_rate (
  company_id uuid primary key references companies (id) on delete cascade,
  minute timestamptz not null,
  hits int not null
);
alter table mcp_rate enable row level security;

create or replace function mcp_hit(p_company uuid) returns int
language sql as $$
  insert into mcp_rate as r (company_id, minute, hits) values (p_company, date_trunc('minute', now()), 1)
  on conflict (company_id) do update
    set hits = case when r.minute = excluded.minute then r.hits + 1 else 1 end, minute = excluded.minute
  returning hits;
$$;
revoke all on function mcp_hit(uuid) from public, anon, authenticated;
grant execute on function mcp_hit(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 5. Тарифы: заявки, чаты и статистика в Claude — только Pro.
--    Настройки бота в Claude доступны на всех тарифах. Меняется здесь, без деплоя.
-- ---------------------------------------------------------------------
update plans set features = coalesce(features, '{}'::jsonb) || jsonb_build_object('mcp_data', code = 'pro');

commit;

-- ПРОВЕРКА:
--   select client_name, status, pause_until, last_message_at, updated_at from chat_sessions order by last_message_at desc limit 5;
