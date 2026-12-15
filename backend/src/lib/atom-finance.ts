import { createAdminClient } from "./supabase/server";
import { getPlans } from "./plans";
import { ATOM_APIKEY, tashkentTime } from "./atom";

/**
 * Платежи, возвраты и выплаты бонусов DexaAI → ATOM (ТЗ для ATOM: ATOM-finance.md).
 * Одна функция ATOM на всё: POST <ATOM_FINANCE_URL> { p_key, p_event }; ATOM сохраняет событие
 * по event_id, повтор того же события ничего не меняет (идемпотентность).
 *
 * Отправка — сразу после записи и, если не удалось, заново каждую минуту (/api/cron/tick):
 * в таблице отмечается atom_sent_at. Выключено, пока не заданы ATOM_FINANCE_URL и ATOM_DEXA_KEY.
 */

const url = () => process.env.ATOM_FINANCE_URL?.trim() || "";
const key = () => process.env.ATOM_FINANCE_KEY?.trim() || process.env.ATOM_DEXA_KEY?.trim() || "";
export const atomFinanceEnabled = () => Boolean(url() && key());
/**
 * Первые 10 попыток — каждую минуту, дальше — раз в час (ATOM может лежать долго), после 200 — не
 * отправляем сами: событие видно в «Финансах» с ошибкой.
 */
const FAST_ATTEMPTS = 10;
const MAX_ATTEMPTS = 200;

async function post(event: Record<string, unknown>) {
  const res = await fetch(url(), {
    method: "POST",
    headers: { apikey: ATOM_APIKEY, "Content-Type": "application/json" },
    body: JSON.stringify({ p_key: key(), p_event: event }),
    signal: AbortSignal.timeout(10_000),
  });
  const raw = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(raw);
  } catch {}
  if (res.ok && data?.ok === true) return;
  throw new Error(`HTTP ${res.status}: ${raw.slice(0, 300)}`);
}

async function planName(code: string) {
  return (await getPlans()).find((p) => p.code === code)?.name ?? code;
}

/** Событие платежа или возврата (сумма возврата — со знаком минус). */
export async function paymentEvent(p: any) {
  return {
    event_id: `payment:${p.id}`,
    type: p.kind === "refund" ? "refund" : "payment",
    payment_id: p.id,
    refund_of: p.refund_of ?? null,
    kind: p.kind,
    client: { id: p.company_id, name: p.company_name },
    seller_id: p.seller_id ?? null,
    seller_name: p.sellers?.name ?? null,
    amount: Number(p.amount),
    currency: "UZS",
    date: tashkentTime(p.paid_at),
    plan: { code: p.plan, name: await planName(p.plan) },
    months: p.months,
    bonus: { rate: Number(p.bonus_rate), amount: Number(p.bonus) },
  };
}

export function payoutEvent(p: any) {
  return {
    event_id: `payout:${p.id}`,
    type: "bonus_payout",
    payout_id: p.id,
    seller_id: p.seller_id,
    seller_name: p.sellers?.name ?? null,
    month: String(p.month).slice(0, 7),
    amount: Number(p.amount),
    currency: "UZS",
    date: tashkentTime(p.paid_at),
  };
}

async function deliver(table: "payments" | "seller_payouts", row: any, event: Record<string, unknown>) {
  const supabase = createAdminClient();
  try {
    await post(event);
    await supabase.from(table).update({ atom_sent_at: new Date().toISOString(), atom_error: null }).eq("id", row.id);
    return true;
  } catch (e: any) {
    const error = String(e?.message ?? e).slice(0, 500);
    await supabase.from(table).update({ atom_attempts: (Number(row.atom_attempts) || 0) + 1, atom_error: error }).eq("id", row.id);
    console.error(`[atom-finance] ${event.event_id} не отправлено: ${error}`);
    return false;
  }
}

/** Один платёж сразу после записи. Никогда не бросает. */
export async function sendPaymentToAtom(paymentId: string) {
  if (!atomFinanceEnabled()) return false;
  const { data } = await createAdminClient().from("payments").select("*, sellers(name)").eq("id", paymentId).maybeSingle();
  if (!data || data.atom_sent_at) return false;
  return deliver("payments", data, await paymentEvent(data));
}

export async function sendPayoutToAtom(payoutId: string) {
  if (!atomFinanceEnabled()) return false;
  const { data } = await createAdminClient().from("seller_payouts").select("*, sellers(name)").eq("id", payoutId).maybeSingle();
  if (!data || data.atom_sent_at) return false;
  return deliver("seller_payouts", data, payoutEvent(data));
}

/** Каждую минуту: всё, что ещё не ушло в ATOM (по 25 за раз, старые первыми). hourly — и давно не уходящее. */
export async function flushAtomFinance(hourly = false) {
  if (!atomFinanceEnabled()) return { enabled: false };
  const supabase = createAdminClient();
  const limit = hourly ? MAX_ATTEMPTS : FAST_ATTEMPTS;
  const [{ data: payments, error: pe }, { data: payouts, error: oe }] = await Promise.all([
    supabase.from("payments").select("*, sellers(name)").is("atom_sent_at", null).lt("atom_attempts", limit).order("created_at").limit(25),
    supabase.from("seller_payouts").select("*, sellers(name)").is("atom_sent_at", null).lt("atom_attempts", limit).order("created_at").limit(25),
  ]);
  // Таблиц ещё нет (migration-sellers.sql не выполнена) — молча.
  if (pe || oe) return { enabled: true, skipped: (pe ?? oe)!.message };
  let sent = 0;
  for (const p of payments ?? []) if (await deliver("payments", p, await paymentEvent(p))) sent++;
  for (const p of payouts ?? []) if (await deliver("seller_payouts", p, payoutEvent(p))) sent++;
  return { enabled: true, pending: (payments ?? []).length + (payouts ?? []).length, sent };
}
