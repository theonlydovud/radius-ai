# ТЗ для ATOM: платежи и бонусы DexaAI

DexaAI отправляет в ATOM каждый платёж клиента, каждый возврат и каждую выплату бонуса продавцу.
Нужна одна функция на стороне ATOM — по аналогии с `dexa_lead`.

## 1. Функция

```sql
create or replace function public.dexa_finance(p_key text, p_event jsonb)
returns jsonb
```

- Вызов: `POST https://<проект ATOM>.supabase.co/rest/v1/rpc/dexa_finance`
- Заголовки: `apikey: <publishable key ATOM>`, `Content-Type: application/json`
- Тело: `{ "p_key": "<ключ DexaAI>", "p_event": { ... } }`
- `p_key` — тот же ключ, что и для `dexa_lead`. Неверный ключ → ошибка.
- Успех — ответ ровно `{"ok": true}`. Любой другой ответ или HTTP-код DexaAI считает ошибкой и повторяет.

## 2. Идемпотентность (обязательно)

У каждого события есть `event_id`. Одно и то же событие может прийти несколько раз
(обрыв сети, таймаут 10 секунд, повтор). Если `event_id` уже сохранён — ничего не менять и вернуть `{"ok": true}`.

Например: `unique (event_id)` и `insert ... on conflict (event_id) do nothing`.

Повторы со стороны DexaAI: первые 10 попыток — раз в минуту, дальше — раз в час, всего до 200 попыток.
Порядок событий не гарантирован: возврат может прийти раньше своего платежа.

## 3. События

Все суммы — целые числа в сумах (UZS), без копеек. Дата — время Ташкента, формат `2026-12-15T14:30:00+05:00`.

### 3.1. Платёж — `type: "payment"`

```json
{
  "event_id": "payment:6f1c…",
  "type": "payment",
  "payment_id": "6f1c…",
  "refund_of": null,
  "kind": "first",
  "client": { "id": "a3b2…", "name": "Radius Logistics" },
  "seller_id": "91d0…",
  "seller_name": "Азиз",
  "amount": 400000,
  "currency": "UZS",
  "date": "2026-12-15T14:30:00+05:00",
  "plan": { "code": "pro", "name": "Pro" },
  "months": 1,
  "bonus": { "rate": 0.3, "amount": 120000 }
}
```

| Поле | Значение |
|---|---|
| `kind` | `first` — первый платёж клиента, `renewal` — продление |
| `client.id` | id компании в DexaAI (не меняется) |
| `seller_id`, `seller_name` | продавец клиента на момент платежа; `null`, если продавца нет |
| `months` | на сколько месяцев оплачено (1 месяц = 30 дней) |
| `bonus.rate` | 0.3 для первого платежа, 0.1 для продления, 0 без продавца |
| `bonus.amount` | бонус продавца с этого платежа |

### 3.2. Возврат — `type: "refund"`

Отдельное событие, исходный платёж не меняется.

```json
{
  "event_id": "payment:c7e4…",
  "type": "refund",
  "payment_id": "c7e4…",
  "refund_of": "6f1c…",
  "kind": "refund",
  "client": { "id": "a3b2…", "name": "Radius Logistics" },
  "seller_id": "91d0…",
  "seller_name": "Азиз",
  "amount": -200000,
  "currency": "UZS",
  "date": "2026-12-20T11:00:00+05:00",
  "plan": { "code": "pro", "name": "Pro" },
  "months": 0,
  "bonus": { "rate": 0.3, "amount": -60000 }
}
```

- `amount` и `bonus.amount` — отрицательные.
- `refund_of` — `payment_id` возвращаемого платежа.
- Возврат может быть частичным. По одному платежу может быть несколько возвратов.

### 3.3. Выплата бонуса продавцу — `type: "bonus_payout"`

Админ DexaAI отметил, что бонус продавца за месяц выплачен.

```json
{
  "event_id": "payout:58aa…",
  "type": "bonus_payout",
  "payout_id": "58aa…",
  "seller_id": "91d0…",
  "seller_name": "Азиз",
  "month": "2026-12",
  "amount": 180000,
  "currency": "UZS",
  "date": "2027-01-03T10:15:00+05:00"
}
```

На один месяц у продавца бывает не больше одной выплаты.

## 4. Что ATOM делает с событиями

На стороне ATOM — по своему усмотрению. Минимум:

- сохранить событие целиком (`event_id`, `type`, весь `p_event` в jsonb);
- выручка = сумма `amount` по `payment` и `refund`;
- бонусы продавца за месяц = сумма `bonus.amount` по его `seller_id`;
- выплачено продавцу = сумма `bonus_payout`.

## 5. Что прислать нам

Когда функция готова, пришлите адрес функции. Его укажут в DexaAI (переменная `ATOM_FINANCE_URL`),
и DexaAI сама отправит все накопленные платежи и выплаты.
