"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, FileText, Loader2, Plus, Receipt, RotateCcw, Trash2, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { call, CopyButton, day, dayTime, INVOICE, KIND, lastMonths, money, monthLabel, Pill, thisMonth } from "./shared";
import { cn } from "@/lib/utils";

/**
 * «Финансы» владельца платформы: выручка за период, MRR, подписки по тарифам, отток, прогноз,
 * продавцы и их бонусы (с отметкой «выплачен»), расходы и чистая прибыль за месяц, счета,
 * все платежи с фильтрами и выгрузкой в Excel. Оплаты вводятся вручную: «Записать оплату» или «Оплачен» у счёта.
 */

export type FinanceData = {
  period: { from: string; to: string; label: string; first: Sum; renewal: Sum; refund: Sum; total: number; bonus: number };
  mrr: number;
  by_plan: { code: string; name: string; price: number; count: number }[];
  active: number;
  churn: { month: string; count: number; companies: { id: string; name: string; plan: string | null; period_end: string }[] };
  forecast: { count: number; sum: number; companies: { id: string; name: string; plan: string; price: number; period_end: string }[] };
  sellers: SellerRow[];
  month: { month: string; first: Sum; renewal: Sum; refund: Sum; total: number; bonus: number; expenses: Expense[]; expenses_total: number; net: number };
  atom: { enabled: boolean; pending: number; failed: number; last_error: string | null };
  payment_details: string;
  companies: { id: string; name: string; seller_id: string | null; plan: string | null }[];
};
type Sum = { count: number; sum: number };
export type SellerRow = {
  id: string;
  name: string;
  phone: string | null;
  login: string;
  code: string;
  is_active: boolean;
  link: string;
  clients: number;
  period: { first: Sum; renewal: Sum; refund: Sum; total: number; bonus: number };
  month: { first: Sum; renewal: Sum; refund: Sum; total: number; bonus: number; payout: { amount: number; paid_at: string } | null };
};
type Expense = { id: string; category: string; amount: number; note: string | null };
type Payment = {
  id: string;
  paid_at: string;
  company_id: string | null;
  company_name: string;
  seller_id: string | null;
  seller_name: string | null;
  kind: string;
  plan: string;
  plan_name: string;
  months: number;
  amount: number;
  bonus: number;
  method: string | null;
  note: string | null;
  refundable: number;
  atom_sent: boolean;
  atom_error: string | null;
};
type InvoiceRow = { id: string; number: number; company_id: string; company_name: string | null; seller_name: string | null; plan: string; months: number; amount: number; status: string; created_at: string; link: string };

const PLANS = [
  { code: "start", name: "Start" },
  { code: "business", name: "Business" },
  { code: "pro", name: "Pro" },
];
const CATEGORY: Record<string, string> = { servers: "Серверы", api: "API (Gemini и др.)", ads: "Реклама", other: "Другое" };

/** Сегодня по Ташкенту: «2026-12-15». */
const today = () => new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 10);

function presetRange(kind: string): { from: string; to: string } {
  const t = today();
  if (kind === "day") return { from: t, to: t };
  if (kind === "year") return { from: `${t.slice(0, 4)}-01-01`, to: t };
  return { from: `${t.slice(0, 7)}-01`, to: t };
}

export function FinanceTab() {
  const [preset, setPreset] = useState("month");
  const [range, setRange] = useState(presetRange("month"));
  const [month, setMonth] = useState(thisMonth());
  const [data, setData] = useState<FinanceData | null>(null);
  const [error, setError] = useState("");
  const [invoices, setInvoices] = useState<InvoiceRow[] | null>(null);
  const [dialog, setDialog] = useState<{ kind: "record" } | { kind: "paid"; invoice: InvoiceRow } | { kind: "refund"; payment: Payment } | null>(null);
  const [reload, setReload] = useState(0);

  const load = useCallback(async () => {
    try {
      const [f, i] = await Promise.all([call(`/api/platform/finance?from=${range.from}&to=${range.to}&month=${month}`), call("/api/platform/invoices?status=open")]);
      setData(f.data);
      setInvoices(i.data);
      setError("");
    } catch (e: any) {
      setError(e?.message ?? "Не получилось загрузить финансы.");
    }
  }, [range, month]);

  useEffect(() => {
    load();
  }, [load, reload]);

  const refresh = () => setReload((n) => n + 1);

  return (
    <div className="mt-5 space-y-5">
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      {/* Выручка за период */}
      <Card className="p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-slate-900">Выручка за период</p>
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              ["day", "День"],
              ["month", "Месяц"],
              ["year", "Год"],
              ["custom", "Свой"],
            ].map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setPreset(k);
                  if (k !== "custom") setRange(presetRange(k));
                }}
                className={cn("rounded-lg px-2.5 py-1 text-xs", preset === k ? "bg-[#121318] text-white" : "text-slate-600 hover:bg-slate-100")}
              >
                {label}
              </button>
            ))}
            {preset === "custom" && (
              <span className="flex items-center gap-1">
                <Input type="date" value={range.from} onChange={(e) => e.target.value && setRange((r) => ({ ...r, from: e.target.value }))} className="h-8 w-36 text-xs" />
                <span className="text-slate-400">—</span>
                <Input type="date" value={range.to} onChange={(e) => e.target.value && setRange((r) => ({ ...r, to: e.target.value }))} className="h-8 w-36 text-xs" />
              </span>
            )}
          </div>
        </div>
        {!data ? (
          <Loading />
        ) : (
          <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
            <Tile label="Новые оплаты" value={money(data.period.first.sum)} hint={`${data.period.first.count} шт.`} />
            <Tile label="Продления" value={money(data.period.renewal.sum)} hint={`${data.period.renewal.count} шт.`} />
            <Tile label="Возвраты" value={money(data.period.refund.sum)} hint={`${data.period.refund.count} шт.`} tone={data.period.refund.count ? "text-red-600" : undefined} />
            <Tile label="Итог" value={money(data.period.total)} hint={`бонусы продавцов: ${money(data.period.bonus)}`} strong />
          </div>
        )}
      </Card>

      {data && (
        <>
          {/* Подписки */}
          <div className="grid gap-3 md:grid-cols-3">
            <Card className="p-4">
              <p className="text-xs text-slate-500">MRR — доход от подписок в месяц</p>
              <p className="mt-1 text-2xl font-semibold text-slate-900">{money(data.mrr)}</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {data.by_plan.map((p) => (
                  <span key={p.code} className="rounded-lg bg-slate-100 px-2 py-1 text-xs text-slate-700">
                    {p.name} ({money(p.price)}): <b>{p.count}</b>
                  </span>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-slate-400">Активных подписок: {data.active}. Без тестовых и своих компаний.</p>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-slate-500">Отток за {monthLabel(data.churn.month)} — не продлили</p>
              <p className={cn("mt-1 text-2xl font-semibold", data.churn.count ? "text-amber-600" : "text-slate-900")}>{data.churn.count}</p>
              <ul className="mt-1 space-y-0.5 text-xs text-slate-600">
                {data.churn.companies.slice(0, 6).map((c) => (
                  <li key={c.id}>
                    {c.name} · {c.plan ?? "—"} · до {day(c.period_end)}
                  </li>
                ))}
              </ul>
            </Card>
            <Card className="p-4">
              <p className="text-xs text-slate-500">Прогноз: заканчиваются за 30 дней</p>
              <p className="mt-1 text-2xl font-semibold text-slate-900">{money(data.forecast.sum)}</p>
              <p className="text-xs text-slate-400">ожидаемые продления: {data.forecast.count}</p>
              <ul className="mt-1 space-y-0.5 text-xs text-slate-600">
                {data.forecast.companies.slice(0, 6).map((c) => (
                  <li key={c.id}>
                    {day(c.period_end)} · {c.name} · {c.plan}
                  </li>
                ))}
              </ul>
            </Card>
          </div>

          {/* Месяц: прибыль, расходы, продавцы */}
          <MonthBlock data={data} month={month} setMonth={setMonth} onChange={refresh} />

          {/* Счета */}
          <Card className="p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-slate-900">Счета, ждущие оплаты</p>
              <Button size="sm" onClick={() => setDialog({ kind: "record" })}>
                <Plus className="h-3.5 w-3.5" /> Записать оплату
              </Button>
            </div>
            {!invoices ? (
              <Loading />
            ) : !invoices.length ? (
              <p className="mt-2 text-sm text-slate-400">Открытых счетов нет.</p>
            ) : (
              <ul className="mt-3 divide-y divide-slate-100">
                {invoices.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span>
                      №{i.number} · <b>{i.company_name ?? "—"}</b> · {i.plan} × {i.months} мес. · <b>{money(i.amount)}</b>
                      <span className="ml-2 text-xs text-slate-400">
                        {day(i.created_at)}
                        {i.seller_name ? ` · продавец ${i.seller_name}` : ""}
                      </span>
                    </span>
                    <span className="flex items-center gap-1">
                      <CopyButton text={i.link} label="Ссылка" />
                      <Button size="sm" variant="outline" onClick={() => setDialog({ kind: "paid", invoice: i })}>
                        <Receipt className="h-3.5 w-3.5" /> Оплачен
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-red-600"
                        onClick={async () => {
                          if (!window.confirm(`Отменить счёт №${i.number}?`)) return;
                          await call("/api/platform/invoices", { action: "cancel", invoice_id: i.id }).catch((e) => setError(e.message));
                          refresh();
                        }}
                      >
                        Отменить
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <PaymentsBlock data={data} reload={reload} onRefund={(payment) => setDialog({ kind: "refund", payment })} />

          <Settings data={data} onChange={refresh} />
        </>
      )}

      {dialog && data && (
        <MoneyDialog
          dialog={dialog}
          data={data}
          onClose={() => setDialog(null)}
          onDone={() => {
            setDialog(null);
            refresh();
          }}
        />
      )}
    </div>
  );
}

function Loading() {
  return (
    <p className="mt-3 flex items-center gap-2 text-sm text-slate-400">
      <Loader2 className="h-4 w-4 animate-spin" /> Загрузка...
    </p>
  );
}

function Tile({ label, value, hint, tone, strong }: { label: string; value: string; hint?: string; tone?: string; strong?: boolean }) {
  return (
    <div className={cn("rounded-xl p-3", strong ? "bg-[#121318] text-white" : "bg-slate-50")}>
      <p className={cn("text-xs", strong ? "text-white/70" : "text-slate-500")}>{label}</p>
      <p className={cn("mt-0.5 text-lg font-semibold", strong ? "text-white" : "text-slate-900", tone)}>{value}</p>
      {hint && <p className={cn("text-[11px]", strong ? "text-white/60" : "text-slate-400")}>{hint}</p>}
    </div>
  );
}

function MonthSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-8 w-44 text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {lastMonths(24).map((m) => (
          <SelectItem key={m} value={m}>
            {monthLabel(m)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function MonthBlock({ data, month, setMonth, onChange }: { data: FinanceData; month: string; setMonth: (m: string) => void; onChange: () => void }) {
  const m = data.month;
  const [category, setCategory] = useState("servers");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  async function addExpense(e: React.FormEvent) {
    e.preventDefault();
    setBusy("expense");
    setError("");
    try {
      await call("/api/platform/expenses", { action: "add", month, category, amount: Number(amount), note });
      setAmount("");
      setNote("");
      onChange();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  async function payout(s: SellerRow) {
    if (!window.confirm(`Отметить бонус ${s.name} за ${monthLabel(month)} выплаченным: ${money(s.month.bonus)}? Отменить отметку нельзя.`)) return;
    setBusy(s.id);
    setError("");
    try {
      await call("/api/platform/payouts", { seller_id: s.id, month });
      onChange();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy("");
    }
  }

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-slate-900">Месяц: прибыль, расходы и продавцы</p>
        <MonthSelect value={month} onChange={setMonth} />
      </div>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile label="Выручка" value={money(m.total)} hint={`новые ${money(m.first.sum)} · продления ${money(m.renewal.sum)}${m.refund.count ? ` · возвраты ${money(m.refund.sum)}` : ""}`} />
        <Tile label="Расходы" value={money(m.expenses_total)} hint="введены вручную" />
        <Tile label="Бонусы продавцов" value={money(m.bonus)} hint="30% от первой, 10% от продления" />
        <Tile label="Чистая прибыль" value={money(m.net)} hint="выручка − расходы − бонусы" strong tone={m.net < 0 ? "text-red-300" : undefined} />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Расходы</p>
          {!m.expenses.length ? (
            <p className="text-sm text-slate-400">Расходов за месяц нет.</p>
          ) : (
            <ul className="space-y-1">
              {m.expenses.map((e) => (
                <li key={e.id} className="flex items-center justify-between gap-2 text-sm">
                  <span>
                    {CATEGORY[e.category] ?? e.category}
                    {e.note ? <span className="text-slate-400"> · {e.note}</span> : null}
                  </span>
                  <span className="flex items-center gap-1">
                    <b>{money(e.amount)}</b>
                    <button
                      type="button"
                      className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                      aria-label="Удалить расход"
                      onClick={async () => {
                        if (!window.confirm("Удалить этот расход?")) return;
                        await call("/api/platform/expenses", { action: "delete", id: e.id }).catch((x) => setError(x.message));
                        onChange();
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <form onSubmit={addExpense} className="mt-3 grid grid-cols-[1fr_1fr] gap-2 sm:grid-cols-[150px_120px_1fr_auto]">
            <Select value={category} onValueChange={setCategory}>
              <SelectTrigger className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(CATEGORY).map(([k, v]) => (
                  <SelectItem key={k} value={k}>
                    {v}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Сумма" />
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Комментарий" maxLength={300} />
            <Button type="submit" variant="outline" disabled={busy === "expense" || !(Number(amount) > 0)}>
              <Plus className="h-3.5 w-3.5" /> Добавить
            </Button>
          </form>
        </div>

        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Продавцы за {monthLabel(month)}</p>
          {!data.sellers.length ? (
            <p className="text-sm text-slate-400">Продавцов пока нет — добавьте во вкладке «Продавцы».</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {data.sellers.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span>
                    <b>{s.name}</b>
                    <span className="block text-xs text-slate-500">
                      продажи: {s.month.first.count} на {money(s.month.first.sum)} · продления: {s.month.renewal.count} на {money(s.month.renewal.sum)}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <b>{money(s.month.bonus)}</b>
                    {s.month.payout ? (
                      <Pill tone="bg-emerald-50 text-emerald-700">выплачен {day(s.month.payout.paid_at)}</Pill>
                    ) : s.month.bonus > 0 ? (
                      <Button size="sm" variant="outline" disabled={busy === s.id} onClick={() => payout(s)}>
                        Выплачен
                      </Button>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}

function PaymentsBlock({ data, reload, onRefund }: { data: FinanceData; reload: number; onRefund: (p: Payment) => void }) {
  const [filters, setFilters] = useState({ from: "", to: "", company: "", seller: "", plan: "", kind: "" });
  const [rows, setRows] = useState<Payment[] | null>(null);
  const [error, setError] = useState("");
  const qs = useMemo(() => new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString(), [filters]);

  useEffect(() => {
    setRows(null);
    call(`/api/platform/payments${qs ? `?${qs}` : ""}`)
      .then((j) => setRows(j.data))
      .catch((e) => setError(e.message));
  }, [qs, reload]);

  const set = (k: keyof typeof filters) => (v: string) => setFilters((f) => ({ ...f, [k]: v === "all" ? "" : v }));
  const total = rows?.reduce((n, p) => n + p.amount, 0) ?? 0;

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-slate-900">Все платежи</p>
        <a href={`/api/platform/payments?${qs}${qs ? "&" : ""}format=xlsx`} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 px-3 text-xs text-slate-700 hover:bg-slate-50">
          <Download className="h-3.5 w-3.5" /> Скачать Excel
        </a>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-6">
        <Input type="date" value={filters.from} onChange={(e) => set("from")(e.target.value)} className="h-8 text-xs" aria-label="С даты" />
        <Input type="date" value={filters.to} onChange={(e) => set("to")(e.target.value)} className="h-8 text-xs" aria-label="По дату" />
        <Filter value={filters.company} onChange={set("company")} all="Все клиенты" options={data.companies.map((c) => [c.id, c.name])} />
        <Filter value={filters.seller} onChange={set("seller")} all="Все продавцы" options={[["none", "Без продавца"], ...data.sellers.map((s) => [s.id, s.name] as [string, string])]} />
        <Filter value={filters.plan} onChange={set("plan")} all="Все тарифы" options={PLANS.map((p) => [p.code, p.name])} />
        <Filter value={filters.kind} onChange={set("kind")} all="Все типы" options={Object.entries(KIND).map(([k, v]) => [k, v.label])} />
      </div>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      {!rows ? (
        <Loading />
      ) : !rows.length ? (
        <p className="mt-3 text-sm text-slate-400">Платежей нет.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-left text-xs text-slate-500">
                <th className="py-2 pr-2 font-medium">Дата</th>
                <th className="py-2 pr-2 font-medium">Клиент</th>
                <th className="py-2 pr-2 font-medium">Продавец</th>
                <th className="py-2 pr-2 font-medium">Тариф</th>
                <th className="py-2 pr-2 font-medium">Тип</th>
                <th className="py-2 pr-2 text-right font-medium">Сумма</th>
                <th className="py-2 pr-2 text-right font-medium">Бонус</th>
                <th className="py-2 font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className="border-b border-slate-100 align-top">
                  <td className="py-2 pr-2 text-xs text-slate-500">{dayTime(p.paid_at)}</td>
                  <td className="py-2 pr-2">
                    {p.company_name}
                    {(p.method || p.note) && <span className="block text-xs text-slate-400">{[p.method, p.note].filter(Boolean).join(" · ")}</span>}
                  </td>
                  <td className="py-2 pr-2 text-slate-600">{p.seller_name ?? "—"}</td>
                  <td className="py-2 pr-2 text-slate-600">
                    {p.plan_name}
                    {p.months ? ` × ${p.months}` : ""}
                  </td>
                  <td className="py-2 pr-2">
                    <Pill tone={KIND[p.kind].tone}>{KIND[p.kind].label}</Pill>
                  </td>
                  <td className={cn("py-2 pr-2 text-right font-medium", p.amount < 0 ? "text-red-600" : "text-slate-900")}>{money(p.amount)}</td>
                  <td className="py-2 pr-2 text-right text-slate-600">{p.bonus ? money(p.bonus) : "—"}</td>
                  <td className="py-2 text-right">
                    {p.refundable > 0 && (
                      <button type="button" onClick={() => onRefund(p)} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-red-50 hover:text-red-600">
                        <Undo2 className="h-3.5 w-3.5" /> Возврат
                      </button>
                    )}
                    {!p.atom_sent && data.atom.enabled && (
                      <span className="block text-[11px] text-amber-600" title={p.atom_error ?? ""}>
                        не в ATOM
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={5} className="py-2 text-xs text-slate-500">
                  Показано: {rows.length}
                </td>
                <td className="py-2 pr-2 text-right font-semibold">{money(total)}</td>
                <td colSpan={2} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </Card>
  );
}

function Filter({ value, onChange, all, options }: { value: string; onChange: (v: string) => void; all: string; options: [string, string][] }) {
  return (
    <Select value={value || "all"} onValueChange={onChange}>
      <SelectTrigger className="h-8 text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{all}</SelectItem>
        {options.map(([v, label]) => (
          <SelectItem key={v} value={v}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Settings({ data, onChange }: { data: FinanceData; onChange: () => void }) {
  const [text, setText] = useState(data.payment_details);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="grid gap-3 md:grid-cols-2">
      <Card className="p-4">
        <p className="text-sm font-semibold text-slate-900">Реквизиты в счетах</p>
        <p className="text-xs text-slate-500">Клиент видит их на странице счёта.</p>
        <Textarea value={text} onChange={(e) => (setText(e.target.value), setSaved(false))} rows={5} className="mt-2" placeholder={"ООО «DexaAI»\nИНН …\nр/с …\nМФО …\nБанк …"} />
        {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
        <Button
          size="sm"
          variant="outline"
          className="mt-2"
          onClick={async () => {
            setError("");
            try {
              await call("/api/platform/payment-details", { text });
              setSaved(true);
              onChange();
            } catch (e: any) {
              setError(e.message);
            }
          }}
        >
          {saved ? "Сохранено" : "Сохранить"}
        </Button>
      </Card>
      <Card className="p-4">
        <p className="text-sm font-semibold text-slate-900">Отправка в ATOM</p>
        {!data.atom.enabled ? (
          <p className="mt-1 text-sm text-slate-500">
            Выключена: ATOM ещё не принимает платежи. Как только разработчики ATOM сделают приём, в Vercel добавляется адрес (ATOM_FINANCE_URL) — и все
            накопленные платежи уйдут сами.
          </p>
        ) : (
          <p className="mt-1 text-sm text-slate-700">
            {data.atom.pending ? `Ждут отправки: ${data.atom.pending}${data.atom.failed ? `, с ошибкой: ${data.atom.failed}` : ""}.` : "Всё отправлено."}
            {data.atom.last_error && <span className="mt-1 block break-words text-xs text-red-600">{data.atom.last_error}</span>}
          </p>
        )}
      </Card>
    </div>
  );
}

type DialogState = { kind: "record" } | { kind: "paid"; invoice: InvoiceRow } | { kind: "refund"; payment: Payment };

function MoneyDialog({ dialog, data, onClose, onDone }: { dialog: DialogState; data: FinanceData; onClose: () => void; onDone: () => void }) {
  const [company, setCompany] = useState("");
  const [plan, setPlan] = useState("business");
  const [months, setMonths] = useState("1");
  const [amount, setAmount] = useState(dialog.kind === "paid" ? String(dialog.invoice.amount) : dialog.kind === "refund" ? String(dialog.payment.refundable) : "");
  const [paidAt, setPaidAt] = useState(today());
  const [method, setMethod] = useState("");
  const [note, setNote] = useState("");
  const [promo, setPromo] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const chosen = data.companies.find((c) => c.id === company);
  const price = data.by_plan.find((p) => p.code === plan)?.price ?? 0;

  useEffect(() => {
    if (chosen?.plan) setPlan(chosen.plan);
  }, [chosen]);

  async function submit() {
    setSaving(true);
    setError("");
    try {
      if (dialog.kind === "record") {
        await call("/api/platform/payments", { action: "record", company_id: company, plan, months: Number(months), amount: amount || undefined, paid_at: paidAt, method, note, promo: promo || undefined });
      } else if (dialog.kind === "paid") {
        await call("/api/platform/invoices", { action: "paid", invoice_id: dialog.invoice.id, amount, paid_at: paidAt, method, note: note || undefined });
      } else {
        await call("/api/platform/payments", { action: "refund", payment_id: dialog.payment.id, amount, note });
      }
      onDone();
    } catch (e: any) {
      setError(e?.message ?? "Не получилось.");
      setSaving(false);
    }
  }

  const title = dialog.kind === "record" ? "Записать оплату" : dialog.kind === "paid" ? `Счёт №${dialog.invoice.number} оплачен` : `Возврат: ${dialog.payment.company_name}`;
  const hint =
    dialog.kind === "refund"
      ? `Можно вернуть до ${money(dialog.payment.refundable)}. Платёж останется в истории, возврат появится отдельной строкой со знаком минус; бонус продавца уменьшится.`
      : "Компания получит тариф и срок: тот же тариф продлевается с конца текущего срока, другой — начинается с даты оплаты. Изменить платёж потом нельзя — только возврат.";

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{hint}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {dialog.kind === "record" && (
            <>
              <div className="space-y-1.5">
                <Label>Клиент</Label>
                <Select value={company} onValueChange={setCompany}>
                  <SelectTrigger>
                    <SelectValue placeholder="Выберите компанию" />
                  </SelectTrigger>
                  <SelectContent>
                    {data.companies.map((c) => (
                      <SelectItem key={c.id} value={c.id}>
                        {c.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label>Тариф</Label>
                  <Select value={plan} onValueChange={setPlan}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {data.by_plan.map((p) => (
                        <SelectItem key={p.code} value={p.code}>
                          {p.name} · {money(p.price)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>Месяцев</Label>
                  <Input type="number" min={1} max={12} value={months} onChange={(e) => setMonths(e.target.value)} />
                </div>
              </div>
            </>
          )}
          {dialog.kind === "paid" && (
            <p className="text-sm text-slate-700">
              {dialog.invoice.company_name} · {dialog.invoice.plan} × {dialog.invoice.months} мес.
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>{dialog.kind === "refund" ? "Сумма возврата" : "Сумма, сум"}</Label>
              <Input type="number" min={1} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={dialog.kind === "record" ? String(price * (Number(months) || 1)) : ""} />
            </div>
            {dialog.kind !== "refund" && (
              <div className="space-y-1.5">
                <Label>Дата оплаты</Label>
                <Input type="date" value={paidAt} max={today()} onChange={(e) => setPaidAt(e.target.value)} />
              </div>
            )}
          </div>
          {dialog.kind !== "refund" && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Способ</Label>
                <Input value={method} onChange={(e) => setMethod(e.target.value)} placeholder="Перевод, наличные, карта" maxLength={40} />
              </div>
              {dialog.kind === "record" && !chosen?.seller_id && (
                <div className="space-y-1.5">
                  <Label>Промокод продавца</Label>
                  <Input value={promo} onChange={(e) => setPromo(e.target.value.toUpperCase())} maxLength={16} className="uppercase" />
                </div>
              )}
            </div>
          )}
          <div className="space-y-1.5">
            <Label>Комментарий</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
          </div>
          {dialog.kind === "record" && chosen?.seller_id && (
            <p className="text-xs text-slate-500">Продавец: {data.sellers.find((s) => s.id === chosen.seller_id)?.name ?? "—"} — бонус начислится ему.</p>
          )}
          {error && <p className="text-sm text-red-600">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Отмена
          </Button>
          <Button disabled={saving || (dialog.kind === "record" && !company) || (dialog.kind !== "record" && !(Number(amount) > 0))} onClick={submit} className={cn(dialog.kind === "refund" && "bg-red-600 hover:bg-red-700")}>
            {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {dialog.kind === "refund" ? (
              <>
                <RotateCcw className="h-3.5 w-3.5" /> Оформить возврат
              </>
            ) : (
              <>
                <FileText className="h-3.5 w-3.5" /> Записать
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
