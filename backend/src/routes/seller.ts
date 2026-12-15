import { createAdminClient } from "../lib/supabase/server";
import { describeCompany, invalidateAuthCache, sellerSession } from "../lib/auth";
import { getPlans } from "../lib/plans";
import { BONUS_RATE, createInvoice, isMonth, monthEnd, monthOf, monthStart, UserError } from "../lib/billing";
import { frontendUrl } from "../lib/urls";
import { invoiceView } from "./finance";

/**
 * Кабинет продавца DexaAI (вход — dexa.uz/login, логин из таблицы sellers):
 *   GET  /api/seller?month=YYYY-MM  → продавец, ссылка и промокод, его клиенты с подписками,
 *        платежами и счетами, подписки на исходе (7 дней), бонус за месяц
 *   POST /api/seller/action { company_id, action, … }
 *        invoice { plan, months }  — счёт на оплату: продлить или сменить тариф (сумма — цена тарифа × месяцы)
 *        cancel_invoice { invoice_id }
 *        pause / resume            — приостановить подписку (бот молчит) и вернуть
 * Только свои клиенты (companies.seller_id). Удалить клиента и поменять прошлые платежи продавец не может.
 * Оплату отмечает владелец платформы (оплаты вводятся вручную).
 */

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const DAY = 86_400_000;
const PAUSE_REASON = "Подписка приостановлена.";

export const dashboard = {
  async GET(req: Request) {
    const seller = await sellerSession(req);
    if (!seller) return json({ error: "Войдите в кабинет продавца.", code: "unauthorized" }, 401);
    const params = new URL(req.url).searchParams;
    const month = isMonth(params.get("month")) ? params.get("month")! : monthOf(new Date());
    const supabase = createAdminClient();

    const { data: rows, error } = await supabase.from("companies").select("*").eq("seller_id", seller.id).order("created_at", { ascending: false });
    if (error) return json({ error: error.message }, 500);
    const ids = (rows ?? []).map((c: any) => c.id);
    const [payments, invoices, monthPay, payout] = await Promise.all([
      ids.length ? supabase.from("payments").select("*").in("company_id", ids).order("paid_at", { ascending: false }) : { data: [], error: null },
      ids.length ? supabase.from("invoices").select("*").in("company_id", ids).order("created_at", { ascending: false }) : { data: [], error: null },
      supabase.from("payments").select("kind, amount, bonus, company_name, paid_at").eq("seller_id", seller.id).gte("paid_at", monthStart(month)).lt("paid_at", monthEnd(month)),
      supabase.from("seller_payouts").select("amount, paid_at").eq("seller_id", seller.id).eq("month", `${month}-01`).maybeSingle(),
    ]);
    for (const r of [payments, invoices, monthPay]) if (r.error) return json({ error: r.error.message }, 500);
    const plans = await getPlans();
    const planName = (code: string) => plans.find((p) => p.code === code)?.name ?? code;
    const now = Date.now();

    const clients = await Promise.all(
      (rows ?? []).map(async (c: any) => {
        const info = await describeCompany(c);
        const ends = info.status === "trial" || info.status === "expired" ? info.trial_ends_at : info.usage.period_end;
        const state = c.blocked === "banned" ? "banned" : c.blocked === "frozen" ? "paused" : info.status !== "active" ? info.status : info.ai_blocked === "period" ? "ended" : "active";
        return {
          id: c.id,
          name: c.name,
          created_at: c.created_at,
          plan: info.plan,
          state,
          ends_at: ends,
          paused_by_seller: c.blocked === "frozen" && c.settings?.seller_paused === true,
          contact: { name: c.profile?.contact_name ?? null, phone: c.profile?.phone ?? null, telegram: c.profile?.telegram ?? null },
          payments: (payments.data ?? [])
            .filter((p: any) => p.company_id === c.id)
            .map((p: any) => ({ id: p.id, paid_at: p.paid_at, kind: p.kind, plan: planName(p.plan), months: p.months, amount: Number(p.amount), bonus: Number(p.bonus) })),
          invoices: (invoices.data ?? []).filter((i: any) => i.company_id === c.id).map((i: any) => ({ ...invoiceView(i), plan_name: planName(i.plan) })),
        };
      })
    );

    // Напоминания: подписка (или пробный период) заканчивается в ближайшие 7 дней.
    const expiring = clients
      .filter((c) => ["active", "trial"].includes(c.state) && c.ends_at && Date.parse(c.ends_at) >= now && Date.parse(c.ends_at) < now + 7 * DAY)
      .map((c) => ({ id: c.id, name: c.name, state: c.state, ends_at: c.ends_at, plan: c.plan?.name ?? null, open_invoice: c.invoices.some((i: any) => i.status === "open") }))
      .sort((a, b) => Date.parse(a.ends_at!) - Date.parse(b.ends_at!));

    const mp = monthPay.data ?? [];
    const part = (kind: string) => {
      const list = mp.filter((p: any) => p.kind === kind);
      return { count: list.length, sum: list.reduce((n: number, p: any) => n + Number(p.amount), 0), bonus: list.reduce((n: number, p: any) => n + Number(p.bonus), 0) };
    };

    return json({
      data: {
        seller: { name: seller.name, login: seller.login, code: seller.code, link: frontendUrl(`/register?ref=${seller.code}`) },
        plans: plans.map((p) => ({ code: p.code, name: p.name, price: p.price })),
        rates: BONUS_RATE,
        clients,
        expiring,
        bonus: {
          month,
          first: part("first"),
          renewal: part("renewal"),
          refund: part("refund"),
          total: mp.reduce((n: number, p: any) => n + Number(p.bonus), 0),
          payout: payout.data ?? null,
        },
      },
    });
  },
};

export const action = {
  async POST(req: Request) {
    const seller = await sellerSession(req);
    if (!seller) return json({ error: "Войдите в кабинет продавца.", code: "unauthorized" }, 401);
    const b = (await req.json().catch(() => ({}))) as Record<string, any>;
    const supabase = createAdminClient();
    const { data: c } = await supabase.from("companies").select("*").eq("id", String(b.company_id ?? "")).maybeSingle();
    // Чужой клиент выглядит так же, как несуществующий.
    if (!c || c.seller_id !== seller.id) return json({ error: "Клиент не найден." }, 404);
    try {
      switch (b.action) {
        case "invoice": {
          const inv = await createInvoice({ companyId: c.id, plan: String(b.plan ?? ""), months: Number(b.months ?? 1), createdBy: `seller:${seller.id}` });
          return json({ data: invoiceView(inv) });
        }
        case "cancel_invoice": {
          const { data, error } = await supabase
            .from("invoices")
            .update({ status: "cancelled", closed_at: new Date().toISOString() })
            .eq("id", String(b.invoice_id ?? ""))
            .eq("company_id", c.id)
            .eq("status", "open")
            .select("id");
          if (error) throw new Error(error.message);
          if (!data?.length) return json({ error: "Открытый счёт не найден." }, 404);
          return json({ data: { ok: true } });
        }
        case "pause": {
          if (c.blocked) return json({ error: c.blocked === "banned" ? "Клиент заблокирован администрацией." : "Подписка уже приостановлена." }, 400);
          await update(c.id, { blocked: "frozen", blocked_reason: PAUSE_REASON, blocked_at: new Date().toISOString(), settings: { ...(c.settings ?? {}), seller_paused: true } });
          console.warn(`[seller] ${seller.login} приостановил «${c.name}»`);
          return json({ data: { ok: true } });
        }
        case "resume": {
          // Снять можно только свою приостановку: заморозку владельца платформы продавец не трогает.
          if (c.blocked !== "frozen" || c.settings?.seller_paused !== true) return json({ error: "Эту блокировку снимает администрация DexaAI." }, 400);
          const { seller_paused, ...settings } = c.settings ?? {};
          await update(c.id, { blocked: null, blocked_reason: null, blocked_at: null, settings });
          console.warn(`[seller] ${seller.login} возобновил «${c.name}»`);
          return json({ data: { ok: true } });
        }
        default:
          return json({ error: "Неизвестное действие." }, 400);
      }
    } catch (e: any) {
      if (e instanceof UserError) return json({ error: e.message }, 400);
      console.error("[seller]", e?.message ?? e);
      return json({ error: "Не получилось." }, 500);
    }
  },
};

async function update(id: string, patch: Record<string, unknown>) {
  const { error } = await createAdminClient().from("companies").update(patch).eq("id", id);
  if (error) throw new Error(error.message);
  invalidateAuthCache();
}

/** Публичная страница счёта: dexa.uz/invoice/<token>. Без входа — по секретной ссылке. */
export const publicInvoice = {
  async GET(_req: Request, ctx: { params: { token?: string } }) {
    const token = String(ctx.params?.token ?? "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return json({ error: "Счёт не найден." }, 404);
    const supabase = createAdminClient();
    const { data: inv } = await supabase.from("invoices").select("*, companies(name), sellers(name, phone)").eq("token", token).maybeSingle();
    if (!inv) return json({ error: "Счёт не найден." }, 404);
    const [{ data: details }, plans] = await Promise.all([supabase.from("app_settings").select("value").eq("key", "payment_details").maybeSingle(), getPlans()]);
    return json({
      data: {
        number: inv.number,
        company: inv.companies?.name ?? null,
        plan: plans.find((p) => p.code === inv.plan)?.name ?? inv.plan,
        months: inv.months,
        amount: Number(inv.amount),
        status: inv.status,
        created_at: inv.created_at,
        closed_at: inv.closed_at,
        note: inv.note,
        details: (details?.value as any)?.text ?? "",
        seller: inv.sellers ? { name: inv.sellers.name, phone: inv.sellers.phone ?? null } : null,
      },
    });
  },
};
