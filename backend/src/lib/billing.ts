import { randomBytes, randomInt } from "node:crypto";
import { createAdminClient } from "./supabase/server";
import { invalidateAuthCache } from "./auth";
import { findPlan, getPlans } from "./plans";
import { background } from "./background";
import { sendPaymentToAtom } from "./atom-finance";

/**
 * Деньги DexaAI (migration-sellers.sql): продавцы, платежи, счета, бонусы.
 *
 * Оплаты вводятся вручную: владелец платформы отмечает счёт оплаченным или записывает платёж сам.
 * Платёж только добавляется — исправить прошлый можно возвратом (сумма со знаком минус).
 * Первая оплата компании — «first», дальше — «renewal». Бонус продавца считается в момент оплаты:
 * 30% от первой, 10% от продления; возврат уменьшает бонус по той же ставке.
 */

export const BONUS_RATE = { first: 0.3, renewal: 0.1 } as const;
export type PaymentKind = "first" | "renewal" | "refund";
const DAY = 86_400_000;
/** Месяц подписки — 30 дней, как у кнопки «Тариф» в панели владельца. */
const MONTH_DAYS = 30;

// ---------------------------------------------------------------------
// Время по Ташкенту (UTC+5, без летнего времени): месяц бонуса и отчётов
// ---------------------------------------------------------------------

const TZ_MS = 5 * 3_600_000;
/** «2026-12» — месяц момента по Ташкенту. */
export const monthOf = (iso: string | Date) => new Date(new Date(iso).getTime() + TZ_MS).toISOString().slice(0, 7);
/** Начало месяца «2026-12» по Ташкенту, ISO. */
export const monthStart = (month: string) => new Date(`${month}-01T00:00:00+05:00`).toISOString();
/** Начало следующего месяца, ISO. */
export function monthEnd(month: string) {
  const [y, m] = month.split("-").map(Number);
  return monthStart(m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`);
}
export const isMonth = (v: unknown): v is string => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

// ---------------------------------------------------------------------
// Продавцы и закрепление клиентов
// ---------------------------------------------------------------------

/** Код продавца: буквы и цифры без похожих (0/O, 1/I/L). Он же промокод. */
const CODE_ABC = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const newSellerCode = () => Array.from({ length: 6 }, () => CODE_ABC[randomInt(CODE_ABC.length)]).join("");
export const normalizeCode = (v: unknown) => {
  const s = String(v ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{4,16}$/.test(s) ? s : null;
};

/** Активный продавец по коду (реферальная ссылка или промокод). */
export async function sellerByCode(code: unknown): Promise<{ id: string; name: string } | null> {
  const c = normalizeCode(code);
  if (!c) return null;
  const { data } = await createAdminClient().from("sellers").select("id, name, is_active").eq("code", c).maybeSingle();
  return data?.is_active ? { id: data.id, name: data.name } : null;
}

/**
 * Закрепить компанию за продавцом. По ссылке и промокоду — только если продавца ещё нет
 * (клиент закрепляется навсегда); владелец платформы (source = admin) может переназначить
 * или снять (sellerId = null). true — закреплено.
 */
export async function assignSeller(companyId: string, sellerId: string | null, source: "ref" | "promo" | "admin") {
  let q = createAdminClient()
    .from("companies")
    .update({ seller_id: sellerId, seller_source: sellerId ? source : null, seller_set_at: sellerId ? new Date().toISOString() : null })
    .eq("id", companyId);
  if (source !== "admin") q = q.is("seller_id", null);
  const { data, error } = await q.select("id");
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

// ---------------------------------------------------------------------
// Платежи
// ---------------------------------------------------------------------

export type PaymentInput = {
  companyId: string;
  plan: string;
  months: number;
  /** Сумма в сумах; не задана — цена тарифа × месяцы. */
  amount?: number;
  paidAt?: string;
  method?: string | null;
  note?: string | null;
  invoiceId?: string | null;
  /** Промокод продавца: закрепит клиента, если продавца у него ещё нет. */
  promo?: string | null;
  /** Кто записал: «platform:<telegram id>». */
  createdBy: string;
};

const clean = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  return s || null;
};

/** Новый срок компании после оплаты: тот же тариф и срок не истёк — продлеваем с конца срока, иначе с момента оплаты. */
export function nextPeriod(company: { plan?: string | null; period_end?: string | null; status?: string | null }, plan: string, months: number, paidAt: Date) {
  const end = Date.parse(company.period_end ?? "");
  const continues = company.status === "active" && company.plan === plan && Number.isFinite(end) && end > paidAt.getTime();
  const from = continues ? end : paidAt.getTime();
  return { continues, period_start: continues ? null : new Date(from).toISOString(), period_end: new Date(from + months * MONTH_DAYS * DAY).toISOString() };
}

export async function recordPayment(input: PaymentInput) {
  const supabase = createAdminClient();
  const plans = await getPlans();
  const plan = plans.find((p) => p.code === input.plan);
  if (!plan) throw new UserError("Неизвестный тариф.");
  const months = Math.round(Number(input.months));
  if (!Number.isFinite(months) || months < 1 || months > 12) throw new UserError("Срок оплаты: от 1 до 12 месяцев.");
  const amount = input.amount === undefined ? plan.price * months : Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) throw new UserError("Сумма должна быть больше нуля.");
  const paidAt = input.paidAt ? new Date(input.paidAt) : new Date();
  if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + DAY) throw new UserError("Неверная дата оплаты.");

  const { data: company } = await supabase.from("companies").select("*").eq("id", input.companyId).maybeSingle();
  if (!company) throw new UserError("Компания не найдена.");

  if (input.promo && !company.seller_id) {
    const seller = await sellerByCode(input.promo);
    if (!seller) throw new UserError("Промокод не найден.");
    if (await assignSeller(company.id, seller.id, "promo")) company.seller_id = seller.id;
  }

  const { count, error: ce } = await supabase.from("payments").select("id", { count: "exact", head: true }).eq("company_id", company.id).neq("kind", "refund");
  if (ce) throw new Error(ce.message);
  const kind: PaymentKind = count ? "renewal" : "first";
  const rate = company.seller_id ? BONUS_RATE[kind] : 0;

  const { data: payment, error } = await supabase
    .from("payments")
    .insert({
      company_id: company.id,
      company_name: company.name,
      seller_id: company.seller_id ?? null,
      kind,
      plan: plan.code,
      months,
      amount,
      bonus_rate: rate,
      bonus: Math.round(amount * rate),
      paid_at: paidAt.toISOString(),
      method: clean(input.method, 40),
      note: clean(input.note, 500),
      invoice_id: input.invoiceId ?? null,
      created_by: input.createdBy,
    })
    .select("*")
    .single();
  if (error) throw new Error(error.message);

  // Тариф и срок: компания становится платной (пробный период заканчивается).
  const period = nextPeriod(company, plan.code, months, paidAt);
  const patch: Record<string, unknown> = {
    plan: plan.code,
    status: "active",
    trial_ends_at: null,
    period_end: period.period_end,
    limit_notified_at: null,
  };
  if (!period.continues) Object.assign(patch, { period_start: period.period_start, messages_used: 0 });
  const { error: ue } = await supabase.from("companies").update(patch).eq("id", company.id);
  if (ue) console.error(`[billing] платёж ${payment.id} записан, но срок компании не обновлён: ${ue.message}`);
  invalidateAuthCache();

  if (input.invoiceId) {
    await supabase.from("invoices").update({ status: "paid", payment_id: payment.id, closed_at: new Date().toISOString() }).eq("id", input.invoiceId).eq("status", "open");
  }
  background(sendPaymentToAtom(payment.id), "atom-finance");
  console.log(`[billing] оплата ${payment.id.slice(0, 8)}: «${company.name}», ${plan.name} × ${months}, ${amount} сум, ${kind}`);
  return payment;
}

/** Возврат: сумма не больше невозвращённой части платежа; бонус продавца уменьшается по ставке платежа. */
export async function refundPayment(input: { paymentId: string; amount?: number; note?: string | null; createdBy: string }) {
  const supabase = createAdminClient();
  const { data: original } = await supabase.from("payments").select("*").eq("id", input.paymentId).maybeSingle();
  if (!original) throw new UserError("Платёж не найден.");
  if (original.kind === "refund") throw new UserError("Это уже возврат.");
  const { data: refunds, error: re } = await supabase.from("payments").select("amount").eq("refund_of", original.id);
  if (re) throw new Error(re.message);
  const left = Number(original.amount) + (refunds ?? []).reduce((n: number, r: any) => n + Number(r.amount), 0);
  const amount = input.amount === undefined ? left : Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("Сумма возврата должна быть больше нуля.");
  if (amount > left) throw new UserError(`Вернуть можно не больше ${left} сум.`);

  const rate = Number(original.bonus_rate) || 0;
  const { data: refund, error } = await supabase
    .from("payments")
    .insert({
      company_id: original.company_id,
      company_name: original.company_name,
      seller_id: original.seller_id,
      kind: "refund",
      plan: original.plan,
      months: 0,
      amount: -amount,
      bonus_rate: rate,
      bonus: -Math.round(amount * rate),
      paid_at: new Date().toISOString(),
      method: original.method,
      note: clean(input.note, 500),
      refund_of: original.id,
      created_by: input.createdBy,
    })
    .select("*")
    .single();
  if (error) throw new Error(error.message);
  background(sendPaymentToAtom(refund.id), "atom-finance");
  console.log(`[billing] возврат ${refund.id.slice(0, 8)} по платежу ${original.id.slice(0, 8)}: ${amount} сум`);
  return refund;
}

// ---------------------------------------------------------------------
// Счета
// ---------------------------------------------------------------------

export async function createInvoice(input: { companyId: string; plan: string; months: number; createdBy: string; amount?: number; note?: string | null }) {
  const supabase = createAdminClient();
  const plan = (await getPlans()).find((p) => p.code === input.plan);
  if (!plan) throw new UserError("Неизвестный тариф.");
  const months = Math.round(Number(input.months));
  if (!Number.isFinite(months) || months < 1 || months > 12) throw new UserError("Срок: от 1 до 12 месяцев.");
  const amount = input.amount === undefined ? plan.price * months : Math.round(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("Сумма должна быть больше нуля.");
  const { data: company } = await supabase.from("companies").select("id, seller_id").eq("id", input.companyId).maybeSingle();
  if (!company) throw new UserError("Компания не найдена.");
  const { data, error } = await supabase
    .from("invoices")
    .insert({
      token: randomBytes(16).toString("base64url"),
      company_id: company.id,
      seller_id: company.seller_id ?? null,
      plan: plan.code,
      months,
      amount,
      note: clean(input.note, 500),
      created_by: input.createdBy,
    })
    .select("*")
    .single();
  if (error) throw new Error(error.message);
  return data;
}

/** Цена тарифа × месяцы — то, что увидит продавец в форме счёта. */
export async function planPrice(code: string, months: number) {
  return findPlan(await getPlans(), code).price * months;
}

/** Ошибка, которую можно показать человеку как есть (400). */
export class UserError extends Error {}
