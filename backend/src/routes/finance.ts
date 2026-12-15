import { randomInt } from "node:crypto";
import { createAdminClient } from "../lib/supabase/server";
import { describeCompany, hashPassword, invalidateAuthCache, platformSession } from "../lib/auth";
import { getPlans } from "../lib/plans";
import { dayEnd, dayStart, isDay } from "../lib/dates";
import { background } from "../lib/background";
import { isTestCompany } from "./platform";
import {
  assignSeller,
  createInvoice,
  isMonth,
  monthEnd,
  monthOf,
  monthStart,
  newSellerCode,
  recordPayment,
  refundPayment,
  sellerByCode,
  UserError,
} from "../lib/billing";
import { atomFinanceEnabled, sendPayoutToAtom } from "../lib/atom-finance";
import { xlsx } from "../lib/xlsx";
import { tashkentTime } from "../lib/atom";
import { frontendUrl } from "../lib/urls";

/**
 * «Финансы» и «Продавцы» в панели владельца платформы (только по его куке, остальным — 404):
 *   GET  /api/platform/finance?from=&to=&month=  → выручка за период, MRR, подписки по тарифам, отток,
 *        прогноз продлений, продавцы с бонусами, расходы и чистая прибыль за месяц, состояние отправки в ATOM
 *   GET  /api/platform/payments?from=&to=&company=&seller=&plan=&kind=[&format=xlsx] → платежи (или файл Excel)
 *   POST /api/platform/payments { action: record | refund, … }
 *   GET  /api/platform/invoices?status=open  ·  POST { action: create | paid | cancel, … }
 *   POST /api/platform/sellers  { action: create | update | password | assign, … }
 *   POST /api/platform/payouts  { seller_id, month }   — отметить бонус за месяц выплаченным
 *   POST /api/platform/expenses { action: add | delete, … }
 *   POST /api/platform/payment-details { text }       — реквизиты в счетах
 * Оплаты — только вручную (lib/billing.ts).
 */

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const notFound = () => json({ error: "Not found" }, 404);
const DAY = 86_400_000;

async function guard(req: Request) {
  return platformSession(req);
}

/** Ошибки для человека — 400 с текстом, остальное — 500 (таблиц нет — подсказка про миграцию). */
function failure(e: any) {
  if (e instanceof UserError) return json({ error: e.message }, 400);
  const msg = String(e?.message ?? e);
  const hint = /relation .* does not exist|seller|payments|invoices|could not find the table/i.test(msg) ? " Выполните migration-sellers.sql в Supabase." : "";
  console.error("[finance]", msg);
  return json({ error: msg + hint }, 500);
}

async function body(req: Request) {
  return (await req.json().catch(() => ({}))) as Record<string, any>;
}

export const invoiceLink = (token: string) => frontendUrl(`/invoice/${token}`);

/** Период отчёта: from/to (дни по Ташкенту) или текущий месяц. */
function range(params: URLSearchParams) {
  const from = params.get("from");
  const to = params.get("to");
  if (isDay(from) && isDay(to)) return { from: dayStart(from), to: dayEnd(to), label: `${from} — ${to}` };
  const month = monthOf(new Date());
  return { from: monthStart(month), to: new Date(Date.parse(monthEnd(month)) - 1).toISOString(), label: month };
}

const sum = (rows: any[], f: (r: any) => number) => rows.reduce((n, r) => n + f(r), 0);

/** Деньги за период: новые оплаты, продления, возвраты и итог. */
function totals(payments: any[]) {
  const by = (k: string) => payments.filter((p) => p.kind === k);
  const pack = (rows: any[]) => ({ count: rows.length, sum: sum(rows, (r) => Number(r.amount)) });
  const first = pack(by("first"));
  const renewal = pack(by("renewal"));
  const refund = pack(by("refund"));
  return { first, renewal, refund, total: first.sum + renewal.sum + refund.sum, bonus: sum(payments, (p) => Number(p.bonus)) };
}

export const finance = {
  async GET(req: Request) {
    if (!(await guard(req))) return notFound();
    try {
      const params = new URL(req.url).searchParams;
      const period = range(params);
      const month = isMonth(params.get("month")) ? params.get("month")! : monthOf(new Date());
      const mFrom = monthStart(month);
      const mTo = monthEnd(month);
      const supabase = createAdminClient();
      const now = Date.now();

      const [periodPay, monthPay, companies, sellers, payouts, expenses, details, unsent] = await Promise.all([
        supabase.from("payments").select("kind, amount, bonus, seller_id").gte("paid_at", period.from).lte("paid_at", period.to),
        supabase.from("payments").select("kind, amount, bonus, seller_id").gte("paid_at", mFrom).lt("paid_at", mTo),
        supabase.from("companies").select("*"),
        supabase.from("sellers").select("id, name, phone, login, code, is_active, created_at").order("created_at"),
        supabase.from("seller_payouts").select("seller_id, amount, paid_at, note").eq("month", `${month}-01`),
        supabase.from("expenses").select("id, category, amount, note, created_at").eq("month", `${month}-01`).order("created_at"),
        supabase.from("app_settings").select("value").eq("key", "payment_details").maybeSingle(),
        supabase.from("payments").select("id, atom_attempts, atom_error").is("atom_sent_at", null).limit(500),
      ]);
      for (const r of [periodPay, monthPay, companies, sellers, payouts, expenses, unsent]) if (r.error) throw new Error(r.error.message);

      const plans = await getPlans();
      const rows = companies.data ?? [];
      const described = await Promise.all(rows.map(async (c: any) => ({ row: c, info: await describeCompany(c), test: isTestCompany(c) })));
      // Платная подписка сейчас: платная компания, не наша, не тестовая, не заблокирована, срок не истёк.
      const paying = described.filter((d) => d.info.status === "active" && !d.info.unlimited && !d.test && d.info.plan && !d.info.blocked && d.info.ai_blocked !== "period");
      const byPlan = plans.map((p) => ({ code: p.code, name: p.name, price: p.price, count: paying.filter((d) => d.info.plan!.code === p.code).length }));
      const mrr = sum(byPlan, (p) => p.price * p.count);

      // Отток за месяц: срок закончился в этом месяце (уже прошёл) и не продлён.
      const churnTo = Math.min(Date.parse(mTo), now);
      const churned = described
        .filter((d) => d.row.status === "active" && !d.info.unlimited && !d.test && d.row.period_end)
        .filter((d) => {
          const end = Date.parse(d.row.period_end);
          return end >= Date.parse(mFrom) && end < churnTo;
        })
        .map((d) => ({ id: d.row.id, name: d.row.name, plan: d.info.plan?.name ?? null, period_end: d.row.period_end }));

      // Прогноз: платные подписки, которые заканчиваются в ближайшие 30 дней.
      const soon = paying
        .filter((d) => {
          const end = Date.parse(d.row.period_end ?? "");
          return end >= now && end < now + 30 * DAY;
        })
        .map((d) => ({ id: d.row.id, name: d.row.name, plan: d.info.plan!.name, price: d.info.plan!.price, period_end: d.row.period_end, seller_id: d.row.seller_id ?? null }))
        .sort((a, b) => Date.parse(a.period_end) - Date.parse(b.period_end));

      const pTotals = totals(periodPay.data ?? []);
      const mTotals = totals(monthPay.data ?? []);
      const expenseSum = sum(expenses.data ?? [], (e) => Number(e.amount));

      const sellerList = (sellers.data ?? []).map((s: any) => {
        const p = (periodPay.data ?? []).filter((x: any) => x.seller_id === s.id);
        const m = (monthPay.data ?? []).filter((x: any) => x.seller_id === s.id);
        const payout = (payouts.data ?? []).find((x: any) => x.seller_id === s.id) ?? null;
        return {
          ...s,
          link: frontendUrl(`/register?ref=${s.code}`),
          clients: rows.filter((c: any) => c.seller_id === s.id).length,
          period: totals(p),
          month: { ...totals(m), payout },
        };
      });

      return json({
        data: {
          period: { ...period, ...pTotals },
          mrr,
          by_plan: byPlan,
          active: paying.length,
          churn: { month, count: churned.length, companies: churned },
          forecast: { count: soon.length, sum: sum(soon, (s) => s.price), companies: soon },
          sellers: sellerList,
          month: {
            month,
            ...mTotals,
            expenses: expenses.data ?? [],
            expenses_total: expenseSum,
            // Чистая прибыль: выручка месяца минус расходы и начисленные бонусы продавцов.
            net: mTotals.total - expenseSum - mTotals.bonus,
          },
          atom: {
            enabled: atomFinanceEnabled(),
            pending: (unsent.data ?? []).length,
            failed: (unsent.data ?? []).filter((p: any) => p.atom_attempts > 0).length,
            last_error: (unsent.data ?? []).find((p: any) => p.atom_error)?.atom_error ?? null,
          },
          payment_details: (details.data?.value as any)?.text ?? "",
          companies: rows
            .map((c: any) => ({ id: c.id, name: c.name, seller_id: c.seller_id ?? null, plan: c.plan ?? null }))
            .sort((a: any, b: any) => a.name.localeCompare(b.name, "ru")),
        },
      });
    } catch (e) {
      return failure(e);
    }
  },
};

const KIND_LABEL: Record<string, string> = { first: "Первая оплата", renewal: "Продление", refund: "Возврат" };

export const payments = {
  async GET(req: Request) {
    if (!(await guard(req))) return notFound();
    try {
      const params = new URL(req.url).searchParams;
      const supabase = createAdminClient();
      let q = supabase.from("payments").select("*, sellers(name)").order("paid_at", { ascending: false }).limit(5000);
      const from = params.get("from");
      const to = params.get("to");
      if (isDay(from)) q = q.gte("paid_at", dayStart(from));
      if (isDay(to)) q = q.lte("paid_at", dayEnd(to));
      for (const [param, column] of [["company", "company_id"], ["seller", "seller_id"], ["plan", "plan"], ["kind", "kind"]] as const) {
        const v = params.get(param);
        if (v === "none" && param === "seller") q = q.is("seller_id", null);
        else if (v) q = q.eq(column, v);
      }
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      const rows = data ?? [];
      // Сколько ещё можно вернуть по каждому платежу.
      const refunded = new Map<string, number>();
      for (const r of rows) if (r.refund_of) refunded.set(r.refund_of, (refunded.get(r.refund_of) ?? 0) - Number(r.amount));
      const plans = await getPlans();
      const planName = (code: string) => plans.find((p) => p.code === code)?.name ?? code;

      if (params.get("format") === "xlsx") {
        const sheet = [
          ["Дата", "Клиент", "Продавец", "Тариф", "Месяцев", "Тип", "Сумма, сум", "Бонус продавца, сум", "Способ", "Комментарий", "ID платежа", "Отправлено в ATOM"],
          ...rows.map((p: any) => [
            tashkentTime(p.paid_at).slice(0, 16).replace("T", " "),
            p.company_name,
            p.sellers?.name ?? "",
            planName(p.plan),
            p.months,
            KIND_LABEL[p.kind] ?? p.kind,
            Number(p.amount),
            Number(p.bonus),
            p.method ?? "",
            p.note ?? "",
            p.id,
            p.atom_sent_at ? "да" : "нет",
          ]),
        ];
        const file = xlsx("Платежи", sheet, [17, 28, 20, 10, 9, 15, 14, 18, 12, 30, 38, 10]);
        return new Response(new Uint8Array(file), {
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": `attachment; filename="dexa-payments-${new Date().toISOString().slice(0, 10)}.xlsx"`,
            "Cache-Control": "no-store",
          },
        });
      }
      return json({
        data: rows.map((p: any) => ({
          id: p.id,
          paid_at: p.paid_at,
          company_id: p.company_id,
          company_name: p.company_name,
          seller_id: p.seller_id,
          seller_name: p.sellers?.name ?? null,
          kind: p.kind,
          plan: p.plan,
          plan_name: planName(p.plan),
          months: p.months,
          amount: Number(p.amount),
          bonus: Number(p.bonus),
          method: p.method,
          note: p.note,
          refund_of: p.refund_of,
          refundable: p.kind === "refund" ? 0 : Number(p.amount) - (refunded.get(p.id) ?? 0),
          atom_sent: Boolean(p.atom_sent_at),
          atom_error: p.atom_error,
        })),
      });
    } catch (e) {
      return failure(e);
    }
  },

  async POST(req: Request) {
    const p = await guard(req);
    if (!p) return notFound();
    const b = await body(req);
    const createdBy = `platform:${p.telegramId}`;
    try {
      if (b.action === "record") {
        const payment = await recordPayment({
          companyId: String(b.company_id ?? ""),
          plan: String(b.plan ?? ""),
          months: Number(b.months ?? 1),
          amount: b.amount === undefined || b.amount === "" ? undefined : Number(b.amount),
          paidAt: isDay(b.paid_at) ? new Date(`${b.paid_at}T12:00:00+05:00`).toISOString() : undefined,
          method: b.method,
          note: b.note,
          promo: b.promo || null,
          createdBy,
        });
        return json({ data: payment });
      }
      if (b.action === "refund") {
        const refund = await refundPayment({
          paymentId: String(b.payment_id ?? ""),
          amount: b.amount === undefined || b.amount === "" ? undefined : Number(b.amount),
          note: b.note,
          createdBy,
        });
        return json({ data: refund });
      }
      return json({ error: "Неизвестное действие." }, 400);
    } catch (e) {
      return failure(e);
    }
  },
};

export const invoices = {
  async GET(req: Request) {
    if (!(await guard(req))) return notFound();
    try {
      const status = new URL(req.url).searchParams.get("status");
      let q = createAdminClient().from("invoices").select("*, companies(name), sellers(name)").order("created_at", { ascending: false }).limit(500);
      if (status) q = q.eq("status", status);
      const { data, error } = await q;
      if (error) throw new Error(error.message);
      return json({ data: (data ?? []).map((i: any) => ({ ...invoiceView(i), company_name: i.companies?.name ?? null, seller_name: i.sellers?.name ?? null })) });
    } catch (e) {
      return failure(e);
    }
  },

  async POST(req: Request) {
    const p = await guard(req);
    if (!p) return notFound();
    const b = await body(req);
    const createdBy = `platform:${p.telegramId}`;
    const supabase = createAdminClient();
    try {
      if (b.action === "create") {
        const inv = await createInvoice({
          companyId: String(b.company_id ?? ""),
          plan: String(b.plan ?? ""),
          months: Number(b.months ?? 1),
          amount: b.amount === undefined || b.amount === "" ? undefined : Number(b.amount),
          note: b.note,
          createdBy,
        });
        return json({ data: invoiceView(inv) });
      }
      const { data: inv } = await supabase.from("invoices").select("*").eq("id", String(b.invoice_id ?? "")).maybeSingle();
      if (!inv) return json({ error: "Счёт не найден." }, 404);
      if (inv.status !== "open") return json({ error: inv.status === "paid" ? "Счёт уже оплачен." : "Счёт отменён." }, 400);
      if (b.action === "cancel") {
        await supabase.from("invoices").update({ status: "cancelled", closed_at: new Date().toISOString() }).eq("id", inv.id).eq("status", "open");
        return json({ data: { ok: true } });
      }
      if (b.action === "paid") {
        // Сумма счёта; другую (например, со скидкой) можно указать при отметке.
        const payment = await recordPayment({
          companyId: inv.company_id,
          plan: inv.plan,
          months: inv.months,
          amount: b.amount === undefined || b.amount === "" ? Number(inv.amount) : Number(b.amount),
          paidAt: isDay(b.paid_at) ? new Date(`${b.paid_at}T12:00:00+05:00`).toISOString() : undefined,
          method: b.method,
          note: b.note ?? `Счёт №${inv.number}`,
          invoiceId: inv.id,
          createdBy,
        });
        return json({ data: payment });
      }
      return json({ error: "Неизвестное действие." }, 400);
    } catch (e) {
      return failure(e);
    }
  },
};

export function invoiceView(i: any) {
  return {
    id: i.id,
    number: i.number,
    company_id: i.company_id,
    seller_id: i.seller_id,
    plan: i.plan,
    months: i.months,
    amount: Number(i.amount),
    status: i.status,
    note: i.note,
    created_at: i.created_at,
    closed_at: i.closed_at,
    link: invoiceLink(i.token),
  };
}

/** Пароль продавца: 3 группы по 4 знака, без похожих символов. */
function newPassword() {
  const abc = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const part = () => Array.from({ length: 4 }, () => abc[randomInt(abc.length)]).join("");
  return `${part()}-${part()}-${part()}`;
}

const cleanText = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export const sellers = {
  async POST(req: Request) {
    if (!(await guard(req))) return notFound();
    const b = await body(req);
    const supabase = createAdminClient();
    try {
      if (b.action === "create") {
        const name = cleanText(b.name, 100);
        const login = cleanText(b.login, 40).toLowerCase();
        if (!name) return json({ error: "Укажите имя продавца." }, 400);
        if (!/^[a-z0-9._-]{3,40}$/.test(login)) return json({ error: "Логин: латиница, цифры, точка, дефис или подчёркивание, от 3 знаков." }, 400);
        // Логин не должен совпадать ни с компанией, ни с сотрудником: вход общий.
        const [{ data: u }, { data: c }] = await Promise.all([
          supabase.from("app_users").select("id").eq("login", login).maybeSingle(),
          supabase.from("companies").select("id").eq("login", login).maybeSingle(),
        ]);
        if (u || c) return json({ error: "Такой логин уже занят." }, 400);
        const password = newPassword();
        const password_hash = await hashPassword(password);
        for (let attempt = 0; attempt < 5; attempt++) {
          const { data, error } = await supabase
            .from("sellers")
            .insert({ name, phone: cleanText(b.phone, 40) || null, login, password_hash, code: newSellerCode() })
            .select("id, name, login, code")
            .single();
          if (!error) return json({ data: { ...data, password, link: frontendUrl(`/register?ref=${data.code}`) } });
          if (/sellers_login_key/.test(error.message)) return json({ error: "Такой логин уже занят." }, 400);
          if (!/sellers_code_key/.test(error.message)) throw new Error(error.message);
        }
        throw new Error("Не удалось подобрать код продавца.");
      }
      if (b.action === "update") {
        const patch: Record<string, unknown> = {};
        if (typeof b.name === "string" && cleanText(b.name, 100)) patch.name = cleanText(b.name, 100);
        if (typeof b.phone === "string") patch.phone = cleanText(b.phone, 40) || null;
        if (typeof b.is_active === "boolean") patch.is_active = b.is_active;
        const { error } = await supabase.from("sellers").update(patch).eq("id", String(b.id ?? ""));
        if (error) throw new Error(error.message);
        return json({ data: { ok: true } });
      }
      if (b.action === "password") {
        const password = newPassword();
        const { data, error } = await supabase.from("sellers").update({ password_hash: await hashPassword(password) }).eq("id", String(b.id ?? "")).select("login").maybeSingle();
        if (error) throw new Error(error.message);
        if (!data) return json({ error: "Продавец не найден." }, 404);
        return json({ data: { login: data.login, password } });
      }
      if (b.action === "assign") {
        const sellerId = b.seller_id ? String(b.seller_id) : null;
        if (sellerId) {
          const { data } = await supabase.from("sellers").select("id").eq("id", sellerId).maybeSingle();
          if (!data) return json({ error: "Продавец не найден." }, 404);
        }
        await assignSeller(String(b.company_id ?? ""), sellerId, "admin");
        invalidateAuthCache();
        return json({ data: { ok: true } });
      }
      return json({ error: "Неизвестное действие." }, 400);
    } catch (e) {
      return failure(e);
    }
  },
};

export const payouts = {
  async POST(req: Request) {
    if (!(await guard(req))) return notFound();
    const b = await body(req);
    if (!isMonth(b.month)) return json({ error: "Укажите месяц." }, 400);
    const supabase = createAdminClient();
    try {
      const { data: rows, error } = await supabase
        .from("payments")
        .select("bonus")
        .eq("seller_id", String(b.seller_id ?? ""))
        .gte("paid_at", monthStart(b.month))
        .lt("paid_at", monthEnd(b.month));
      if (error) throw new Error(error.message);
      const amount = sum(rows ?? [], (r) => Number(r.bonus));
      if (amount <= 0) return json({ error: "За этот месяц бонуса нет." }, 400);
      const { data, error: ie } = await supabase
        .from("seller_payouts")
        .insert({ seller_id: String(b.seller_id), month: `${b.month}-01`, amount, note: cleanText(b.note, 300) || null })
        .select("id")
        .single();
      if (ie) {
        if (/duplicate|unique/i.test(ie.message)) return json({ error: "Бонус за этот месяц уже отмечен выплаченным." }, 400);
        throw new Error(ie.message);
      }
      background(sendPayoutToAtom(data.id), "atom-finance");
      return json({ data: { id: data.id, amount } });
    } catch (e) {
      return failure(e);
    }
  },
};

const EXPENSE_CATEGORIES = ["servers", "api", "ads", "other"];

export const expenses = {
  async POST(req: Request) {
    if (!(await guard(req))) return notFound();
    const b = await body(req);
    const supabase = createAdminClient();
    try {
      if (b.action === "add") {
        if (!isMonth(b.month)) return json({ error: "Укажите месяц." }, 400);
        if (!EXPENSE_CATEGORIES.includes(b.category)) return json({ error: "Неизвестная статья расходов." }, 400);
        const amount = Math.round(Number(b.amount));
        if (!Number.isFinite(amount) || amount <= 0) return json({ error: "Сумма должна быть больше нуля." }, 400);
        const { error } = await supabase.from("expenses").insert({ month: `${b.month}-01`, category: b.category, amount, note: cleanText(b.note, 300) || null });
        if (error) throw new Error(error.message);
        return json({ data: { ok: true } });
      }
      if (b.action === "delete") {
        const { error } = await supabase.from("expenses").delete().eq("id", String(b.id ?? ""));
        if (error) throw new Error(error.message);
        return json({ data: { ok: true } });
      }
      return json({ error: "Неизвестное действие." }, 400);
    } catch (e) {
      return failure(e);
    }
  },
};

export const paymentDetails = {
  async POST(req: Request) {
    if (!(await guard(req))) return notFound();
    const b = await body(req);
    const text = String(b.text ?? "").trim().slice(0, 2000);
    const { error } = await createAdminClient().from("app_settings").upsert({ key: "payment_details", value: { text }, updated_at: new Date().toISOString() });
    if (error) return failure(error);
    return json({ data: { ok: true } });
  },
};

/** Промокод при записи оплаты: проверить, что продавец есть (для подсказки в форме). */
export const promo = {
  async GET(req: Request) {
    if (!(await guard(req))) return notFound();
    const seller = await sellerByCode(new URL(req.url).searchParams.get("code"));
    return json({ data: seller });
  },
};
