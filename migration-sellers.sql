-- =====================================================================
-- DexaAI: продавцы, платежи, счета, бонусы, расходы.
--
-- Выполнить один раз в Supabase → SQL Editor, целиком, ДО деплоя backend.
-- Повторный запуск безопасен.
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. Продавцы. Входят на dexa.uz/login своим логином, видят только своих клиентов.
--    code — и промокод, и метка реферальной ссылки dexa.uz/register?ref=<code>.
-- ---------------------------------------------------------------------
create table if not exists sellers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text,
  login text not null unique check (login = lower(login)),
  password_hash text not null,
  code text not null unique check (code = upper(code)),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table sellers enable row level security;

-- Клиент закрепляется за продавцом навсегда; поменять может только владелец платформы.
alter table companies add column if not exists seller_id uuid references sellers (id) on delete set null;
alter table companies add column if not exists seller_source text check (seller_source in ('ref', 'promo', 'admin'));
alter table companies add column if not exists seller_set_at timestamptz;
create index if not exists idx_companies_seller on companies (seller_id) where seller_id is not null;

-- Код продавца, с которым человек пришёл на регистрацию.
alter table dexa_signups add column if not exists ref text;

-- ---------------------------------------------------------------------
-- 2. Платежи. Только добавляются: сумму, тип, тариф и дату прошлого платежа поменять
--    и платёж удалить нельзя (триггер ниже). Ошибку исправляет возврат (сумма со знаком минус).
--    seller_id и бонус — на момент оплаты: переназначение клиента их не меняет.
-- ---------------------------------------------------------------------
create table if not exists payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid references companies (id) on delete set null,
  company_name text not null,
  seller_id uuid references sellers (id) on delete set null,
  kind text not null check (kind in ('first', 'renewal', 'refund')),
  plan text not null,
  months integer not null default 1 check (months between 0 and 36),
  amount bigint not null,
  bonus_rate numeric(4, 2) not null default 0,
  bonus bigint not null default 0,
  paid_at timestamptz not null default now(),
  method text,
  note text,
  refund_of uuid references payments (id),
  invoice_id uuid,
  created_by text not null,
  created_at timestamptz not null default now(),
  -- Отправка в ATOM: когда ушло, сколько попыток, последняя ошибка.
  atom_sent_at timestamptz,
  atom_attempts integer not null default 0,
  atom_error text,
  check ((kind = 'refund') = (amount < 0)),
  check (kind <> 'refund' or refund_of is not null)
);
create index if not exists idx_payments_paid on payments (paid_at desc);
create index if not exists idx_payments_company on payments (company_id, paid_at desc);
create index if not exists idx_payments_seller on payments (seller_id, paid_at desc);
create index if not exists idx_payments_atom on payments (created_at) where atom_sent_at is null;
alter table payments enable row level security;

create or replace function payments_immutable() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Платёж удалить нельзя: оформите возврат.';
  end if;
  if new.kind is distinct from old.kind or new.plan is distinct from old.plan or new.months is distinct from old.months
     or new.amount is distinct from old.amount or new.bonus_rate is distinct from old.bonus_rate or new.bonus is distinct from old.bonus
     or new.paid_at is distinct from old.paid_at or new.refund_of is distinct from old.refund_of or new.created_by is distinct from old.created_by
     or new.company_name is distinct from old.company_name
     -- company_id и seller_id становятся null только при удалении компании или продавца.
     or (new.company_id is distinct from old.company_id and new.company_id is not null)
     or (new.seller_id is distinct from old.seller_id and new.seller_id is not null) then
    raise exception 'Прошлый платёж изменить нельзя: оформите возврат.';
  end if;
  return new;
end $$;
drop trigger if exists payments_immutable on payments;
create trigger payments_immutable before update or delete on payments for each row execute function payments_immutable();

-- ---------------------------------------------------------------------
-- 3. Счета: продавец или владелец платформы выставляет, клиент открывает по ссылке
--    dexa.uz/invoice/<token> (реквизиты — app_settings.payment_details). Оплату отмечает
--    владелец платформы: появляется платёж, компания получает тариф и срок.
-- ---------------------------------------------------------------------
create table if not exists invoices (
  id uuid primary key default gen_random_uuid(),
  number bigserial unique,
  token text not null unique,
  company_id uuid not null references companies (id) on delete cascade,
  seller_id uuid references sellers (id) on delete set null,
  plan text not null,
  months integer not null check (months between 1 and 12),
  amount bigint not null check (amount > 0),
  status text not null default 'open' check (status in ('open', 'paid', 'cancelled')),
  payment_id uuid references payments (id),
  note text,
  created_by text not null,
  created_at timestamptz not null default now(),
  closed_at timestamptz
);
create index if not exists idx_invoices_company on invoices (company_id, created_at desc);
create index if not exists idx_invoices_open on invoices (created_at desc) where status = 'open';
alter table invoices enable row level security;

-- ---------------------------------------------------------------------
-- 4. Выплата бонуса продавцу за месяц (месяц по Ташкенту, первое число).
-- ---------------------------------------------------------------------
create table if not exists seller_payouts (
  id uuid primary key default gen_random_uuid(),
  seller_id uuid not null references sellers (id) on delete cascade,
  month date not null,
  amount bigint not null,
  paid_at timestamptz not null default now(),
  note text,
  created_at timestamptz not null default now(),
  atom_sent_at timestamptz,
  atom_attempts integer not null default 0,
  atom_error text,
  unique (seller_id, month)
);
alter table seller_payouts enable row level security;

-- ---------------------------------------------------------------------
-- 5. Расходы — ручной ввод по месяцам. Бонусы продавцов считаются сами и сюда не вносятся.
-- ---------------------------------------------------------------------
create table if not exists expenses (
  id uuid primary key default gen_random_uuid(),
  month date not null,
  category text not null check (category in ('servers', 'api', 'ads', 'other')),
  amount bigint not null check (amount > 0),
  note text,
  created_at timestamptz not null default now()
);
create index if not exists idx_expenses_month on expenses (month);
alter table expenses enable row level security;

commit;

-- ПРОВЕРКА:
--   select count(*) from sellers; select count(*) from payments; select count(*) from invoices;
-- Реквизиты для счетов (текст как есть, с переносами строк):
--   insert into app_settings (key, value) values ('payment_details', '{"text": "ООО ...\nр/с ...\nМФО ..."}')
--   on conflict (key) do update set value = excluded.value;
