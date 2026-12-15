"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { AlarmClock, ChevronDown, FileText, Loader2, LogOut, Pause, Play, RefreshCw, Search, Users, Wallet } from "lucide-react";
import { DexaLogo } from "@/components/brand/dexa-logo";
import { logout } from "@/components/current-user";
import { ThemeToggle } from "@/components/prefs";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { call, CopyButton, day, INVOICE, KIND, lastMonths, money, monthLabel, Pill, STATE, thisMonth } from "@/components/finance/shared";
import { cn } from "@/lib/utils";

/**
 * Кабинет продавца DexaAI: ссылка и промокод, свои клиенты с подписками и оплатами,
 * счета на оплату (продлить или сменить тариф), пауза подписки, напоминания за 7 дней и бонус за месяц.
 * Оплату отмечает владелец платформы — после этого счёт становится «Оплачен», а бонус начисляется.
 */

type Plan = { code: string; name: string; price: number };
type Invoice = { id: string; number: number; plan: string; plan_name: string; months: number; amount: number; status: string; created_at: string; link: string };
type Client = {
  id: string;
  name: string;
  created_at: string;
  plan: Plan | null;
  state: string;
  ends_at: string | null;
  paused_by_seller: boolean;
  contact: { name: string | null; phone: string | null; telegram: string | null };
  payments: { id: string; paid_at: string; kind: string; plan: string; months: number; amount: number; bonus: number }[];
  invoices: Invoice[];
};
type Part = { count: number; sum: number; bonus: number };
type Data = {
  seller: { name: string; login: string; code: string; link: string };
  plans: Plan[];
  rates: { first: number; renewal: number };
  clients: Client[];
  expiring: { id: string; name: string; state: string; ends_at: string; plan: string | null; open_invoice: boolean }[];
  bonus: { month: string; first: Part; renewal: Part; refund: Part; total: number; payout: { amount: number; paid_at: string } | null };
};

export default function SellerPage() {
  const router = useRouter();
  const [data, setData] = useState<Data | null>(null);
  const [month, setMonth] = useState(thisMonth());
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [invoiceFor, setInvoiceFor] = useState<Client | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const j = await call<{ data: Data }>(`/api/seller?month=${month}`);
      setData(j.data);
      setError("");
    } catch (e: any) {
      if (e?.status === 401) return router.replace("/login");
      setError(e?.message ?? "Сервер недоступен.");
    }
  }, [month, router]);

  useEffect(() => {
    load();
  }, [load]);

  async function act(client: Client, action: string, extra: Record<string, unknown> = {}) {
    if (action === "pause" && !window.confirm(`Приостановить подписку «${client.name}»? Бот перестанет отвечать их клиентам, пока вы её не возобновите.`)) return;
    setBusy(client.id);
    try {
      await call("/api/seller/action", { company_id: client.id, action, ...extra });
      await load();
    } catch (e: any) {
      setError(e?.message ?? "Не получилось.");
    } finally {
      setBusy(null);
    }
  }

  const clients = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = data?.clients ?? [];
    return q ? list.filter((c) => [c.name, c.contact.name, c.contact.phone, c.contact.telegram].join(" ").toLowerCase().includes(q)) : list;
  }, [data, query]);

  const b = data?.bonus;
  const activeCount = data?.clients.filter((c) => c.state === "active").length ?? 0;

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-slate-200 bg-surface">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 md:px-8">
          <div className="flex items-center gap-3">
            <DexaLogo size={26} />
            <span className="rounded-full bg-brand px-2.5 py-1 text-[11px] font-semibold text-white">Кабинет продавца</span>
            {data && <span className="hidden text-sm text-slate-500 sm:inline">{data.seller.name}</span>}
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={load} className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Обновить">
              <RefreshCw className="h-4 w-4" />
            </button>
            <ThemeToggle />
            <button type="button" onClick={() => logout("all")} className="ml-1 flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-sm text-slate-500 hover:bg-slate-100 hover:text-red-600">
              <LogOut className="h-4 w-4" />
              Выйти
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-5 px-4 py-6 md:px-8">
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        {!data ? (
          <p className="flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" /> Загрузка...
          </p>
        ) : (
          <>
            {/* Ссылка и промокод */}
            <Card className="p-4">
              <p className="text-sm font-semibold text-slate-900">Ваша ссылка и промокод</p>
              <p className="mt-0.5 text-xs text-slate-500">
                Клиент, который зарегистрировался по ссылке или ввёл промокод, навсегда закрепляется за вами. Бонус: {Math.round(data.rates.first * 100)}% от первой оплаты и{" "}
                {Math.round(data.rates.renewal * 100)}% от каждого продления.
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
                <div className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
                  <span className="truncate font-mono text-sm text-slate-800">{data.seller.link}</span>
                  <CopyButton text={data.seller.link} />
                </div>
                <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
                  <span className="font-mono text-sm font-semibold tracking-widest text-slate-900">{data.seller.code}</span>
                  <CopyButton text={data.seller.code} />
                </div>
              </div>
            </Card>

            {/* Сводка и бонус */}
            <div className="grid gap-3 sm:grid-cols-3">
              <Card className="p-4">
                <p className="flex items-center gap-1.5 text-xs text-slate-500">
                  <Users className="h-3.5 w-3.5" /> Клиентов
                </p>
                <p className="mt-1 text-2xl font-semibold text-slate-900">{data.clients.length}</p>
                <p className="text-xs text-slate-400">с активной подпиской: {activeCount}</p>
              </Card>
              <Card className="p-4 sm:col-span-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 text-xs text-slate-500">
                    <Wallet className="h-3.5 w-3.5" /> Мой бонус
                  </p>
                  <Select value={month} onValueChange={setMonth}>
                    <SelectTrigger className="h-7 w-40 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {lastMonths().map((m) => (
                        <SelectItem key={m} value={m}>
                          {monthLabel(m)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <p className="mt-1 text-2xl font-semibold text-slate-900">{money(b!.total)}</p>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-slate-500">
                  <span>
                    Первые оплаты: {b!.first.count} на {money(b!.first.sum)} → <b className="text-slate-700">{money(b!.first.bonus)}</b>
                  </span>
                  <span>
                    Продления: {b!.renewal.count} на {money(b!.renewal.sum)} → <b className="text-slate-700">{money(b!.renewal.bonus)}</b>
                  </span>
                  {b!.refund.count > 0 && (
                    <span className="text-red-600">
                      Возвраты: {money(b!.refund.sum)} → {money(b!.refund.bonus)}
                    </span>
                  )}
                </div>
                <p className={cn("mt-1 text-xs", b!.payout ? "text-emerald-700" : "text-slate-400")}>
                  {b!.payout ? `Выплачено ${day(b!.payout.paid_at)}: ${money(b!.payout.amount)}` : "Ещё не выплачено"}
                </p>
              </Card>
            </div>

            {/* Напоминания */}
            {data.expiring.length > 0 && (
              <Card className="border-amber-200 bg-amber-50/50 p-4">
                <p className="flex items-center gap-1.5 text-sm font-semibold text-amber-900">
                  <AlarmClock className="h-4 w-4" /> Заканчиваются в ближайшие 7 дней
                </p>
                <ul className="mt-2 space-y-1.5">
                  {data.expiring.map((e) => {
                    const client = data.clients.find((c) => c.id === e.id)!;
                    return (
                      <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                        <span>
                          <b>{e.name}</b> · {e.state === "trial" ? "пробный период" : e.plan} до {day(e.ends_at)}
                          {e.open_invoice && <span className="ml-2 text-xs text-amber-700">счёт выставлен</span>}
                        </span>
                        <Button size="sm" variant="outline" onClick={() => setInvoiceFor(client)}>
                          <FileText className="h-3.5 w-3.5" /> Счёт
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </Card>
            )}

            {/* Клиенты */}
            <div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-slate-900">Мои клиенты</p>
                <div className="relative w-full max-w-xs">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Компания, контакт, телефон" className="pl-9" />
                </div>
              </div>
              {!clients.length ? (
                <Card className="p-6 text-center text-sm text-slate-500">
                  {data.clients.length ? "Никого не нашли." : "Пока нет клиентов. Отправьте ссылку или промокод — клиент появится здесь после регистрации."}
                </Card>
              ) : (
                <div className="space-y-2">
                  {clients.map((c) => {
                    const st = STATE[c.state] ?? STATE.active;
                    const expanded = open === c.id;
                    return (
                      <Card key={c.id} className="p-0">
                        <div className="flex flex-wrap items-center gap-3 p-4">
                          <button type="button" onClick={() => setOpen(expanded ? null : c.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                            <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition-transform", expanded && "rotate-180")} />
                            <span className="min-w-0">
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-slate-900">{c.name}</span>
                                <Pill tone={st.tone}>{st.label}</Pill>
                              </span>
                              <span className="block text-xs text-slate-500">
                                {c.plan ? `${c.plan.name} · ${money(c.plan.price)}/мес` : "Без тарифа"} · {c.state === "trial" || c.state === "expired" ? "пробный до" : "до"} {day(c.ends_at)}
                                {c.contact.phone ? ` · ${c.contact.phone}` : ""}
                                {c.contact.telegram ? ` · ${c.contact.telegram}` : ""}
                              </span>
                            </span>
                          </button>
                          <div className="flex shrink-0 gap-1.5">
                            <Button size="sm" variant="outline" disabled={busy === c.id || c.state === "banned"} onClick={() => setInvoiceFor(c)}>
                              <FileText className="h-3.5 w-3.5" /> Счёт
                            </Button>
                            {c.paused_by_seller ? (
                              <Button size="sm" variant="outline" disabled={busy === c.id} onClick={() => act(c, "resume")}>
                                <Play className="h-3.5 w-3.5" /> Возобновить
                              </Button>
                            ) : (
                              c.state !== "paused" &&
                              c.state !== "banned" && (
                                <Button size="sm" variant="ghost" disabled={busy === c.id} onClick={() => act(c, "pause")}>
                                  <Pause className="h-3.5 w-3.5" /> Приостановить
                                </Button>
                              )
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div className="grid gap-4 border-t border-slate-100 p-4 md:grid-cols-2">
                            <div>
                              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">История оплат</p>
                              {!c.payments.length ? (
                                <p className="text-sm text-slate-400">Оплат ещё не было.</p>
                              ) : (
                                <ul className="space-y-1.5">
                                  {c.payments.map((p) => (
                                    <li key={p.id} className="flex items-center justify-between gap-2 text-sm">
                                      <span className="flex items-center gap-2">
                                        <span className="text-slate-500">{day(p.paid_at)}</span>
                                        <Pill tone={KIND[p.kind].tone}>{KIND[p.kind].label}</Pill>
                                        <span className="text-xs text-slate-500">
                                          {p.plan}
                                          {p.months ? ` × ${p.months} мес.` : ""}
                                        </span>
                                      </span>
                                      <span className={cn("font-medium", p.amount < 0 ? "text-red-600" : "text-slate-900")}>{money(p.amount)}</span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                            <div>
                              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Счета</p>
                              {!c.invoices.length ? (
                                <p className="text-sm text-slate-400">Счетов нет.</p>
                              ) : (
                                <ul className="space-y-2">
                                  {c.invoices.map((i) => (
                                    <li key={i.id} className="rounded-lg bg-slate-50 px-3 py-2 text-sm">
                                      <div className="flex items-center justify-between gap-2">
                                        <span>
                                          №{i.number} · {i.plan_name} × {i.months} мес. · <b>{money(i.amount)}</b>
                                        </span>
                                        <Pill tone={INVOICE[i.status].tone}>{INVOICE[i.status].label}</Pill>
                                      </div>
                                      <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-slate-500">
                                        <span>от {day(i.created_at)}</span>
                                        {i.status === "open" && (
                                          <>
                                            <CopyButton text={i.link} label="Ссылка на счёт" />
                                            <a href={i.link} target="_blank" rel="noreferrer" className="rounded-md px-2 py-1 hover:bg-slate-100 hover:text-slate-900">
                                              Открыть
                                            </a>
                                            <button type="button" className="rounded-md px-2 py-1 text-red-600 hover:bg-red-50" onClick={() => act(c, "cancel_invoice", { invoice_id: i.id })}>
                                              Отменить
                                            </button>
                                          </>
                                        )}
                                      </div>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          </div>
                        )}
                      </Card>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </main>

      {invoiceFor && data && (
        <InvoiceDialog
          client={invoiceFor}
          plans={data.plans}
          onClose={() => setInvoiceFor(null)}
          onDone={async () => {
            await load();
          }}
        />
      )}
    </div>
  );
}

function InvoiceDialog({ client, plans, onClose, onDone }: { client: Client; plans: Plan[]; onClose: () => void; onDone: () => Promise<void> }) {
  const [plan, setPlan] = useState(client.plan?.code ?? plans[0]?.code ?? "business");
  const [months, setMonths] = useState("1");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<Invoice | null>(null);
  const price = plans.find((p) => p.code === plan)?.price ?? 0;
  const changing = client.plan && client.plan.code !== plan;

  async function submit() {
    setSaving(true);
    setError("");
    try {
      const j = await call("/api/seller/action", { company_id: client.id, action: "invoice", plan, months: Number(months) });
      setCreated(j.data);
      await onDone();
    } catch (e: any) {
      setError(e?.message ?? "Не получилось.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Счёт: {client.name}</DialogTitle>
          <DialogDescription>
            Продлить подписку или сменить тариф. Когда клиент оплатит, администрация DexaAI отметит оплату — подписка продлится, а вам начислится бонус.
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <div className="space-y-3">
            <p className="text-sm text-slate-700">
              Счёт №{created.number} на <b>{money(created.amount)}</b> выставлен. Отправьте клиенту ссылку:
            </p>
            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
              <span className="truncate font-mono text-xs text-slate-800">{created.link}</span>
              <CopyButton text={created.link} />
            </div>
            <DialogFooter>
              <Button onClick={onClose}>Готово</Button>
            </DialogFooter>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Тариф</Label>
                <Select value={plan} onValueChange={setPlan}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {plans.map((p) => (
                      <SelectItem key={p.code} value={p.code}>
                        {p.name} · {money(p.price)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label>Месяцев</Label>
                <Select value={months} onValueChange={setMonths}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[1, 2, 3, 6, 12].map((m) => (
                      <SelectItem key={m} value={String(m)}>
                        {m}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <p className="text-sm text-slate-700">
              К оплате: <b>{money(price * Number(months))}</b>
            </p>
            {changing && <p className="text-xs text-amber-700">Смена тарифа: после оплаты новый срок начнётся с даты оплаты.</p>}
            {error && <p className="text-sm text-red-600">{error}</p>}
            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                Отмена
              </Button>
              <Button disabled={saving} onClick={submit}>
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Выставить счёт
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
