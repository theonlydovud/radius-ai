"use client";

import { useCallback, useEffect, useState } from "react";
import { KeyRound, Loader2, Plus, UserMinus, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { call, CopyButton, money } from "./shared";
import type { FinanceData, SellerRow } from "./finance-tab";
import { cn } from "@/lib/utils";

/**
 * «Продавцы» владельца платформы: добавить продавца (пароль показывается один раз), выключить,
 * сменить пароль, их клиенты и ручное переназначение клиента. Бонусы и выплаты — во вкладке «Финансы».
 */

export function SellersTab() {
  const [data, setData] = useState<FinanceData | null>(null);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", phone: "", login: "" });
  const [busy, setBusy] = useState("");
  const [secret, setSecret] = useState<{ name: string; login: string; password: string; link?: string; code?: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const j = await call("/api/platform/finance");
      setData(j.data);
      setError("");
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function run(key: string, body: Record<string, unknown>) {
    setBusy(key);
    setError("");
    try {
      const j = await call("/api/platform/sellers", body);
      await load();
      return j.data;
    } catch (e: any) {
      setError(e.message);
      return null;
    } finally {
      setBusy("");
    }
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const d = await run("create", { action: "create", ...form });
    if (d) {
      setSecret({ name: d.name, login: d.login, password: d.password, link: d.link, code: d.code });
      setForm({ name: "", phone: "", login: "" });
    }
  }

  if (!data) {
    return (
      <div className="mt-5">
        {error ? (
          <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" /> Загрузка...
          </p>
        )}
      </div>
    );
  }

  const unassigned = data.companies.filter((c) => !c.seller_id);

  return (
    <div className="mt-5 space-y-5">
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      {secret && (
        <Card className="border-emerald-200 bg-emerald-50/60 p-4">
          <p className="text-sm font-semibold text-emerald-900">Данные для входа: {secret.name}</p>
          <p className="mt-1 text-xs text-emerald-800">Пароль показан один раз — передайте его продавцу. Вход: dexa.uz/login.</p>
          <div className="mt-2 grid gap-1 text-sm">
            <span>
              Логин: <b className="font-mono">{secret.login}</b>
            </span>
            <span className="flex items-center gap-2">
              Пароль: <b className="font-mono">{secret.password}</b>
              <CopyButton text={`Вход: https://dexa.uz/login\nЛогин: ${secret.login}\nПароль: ${secret.password}`} label="Скопировать вход" />
            </span>
            {secret.link && (
              <span>
                Ссылка: <span className="font-mono text-xs">{secret.link}</span> · промокод <b className="font-mono">{secret.code}</b>
              </span>
            )}
          </div>
          <Button size="sm" variant="outline" className="mt-2" onClick={() => setSecret(null)}>
            Скрыть
          </Button>
        </Card>
      )}

      <Card className="p-4">
        <p className="text-sm font-semibold text-slate-900">Новый продавец</p>
        <form onSubmit={create} className="mt-3 grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Имя" maxLength={100} />
          <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="Телефон" maxLength={40} />
          <Input value={form.login} onChange={(e) => setForm({ ...form, login: e.target.value.toLowerCase() })} placeholder="Логин (латиница)" maxLength={40} />
          <Button type="submit" disabled={busy === "create" || !form.name.trim() || form.login.trim().length < 3}>
            {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />} Добавить
          </Button>
        </form>
        <p className="mt-2 text-xs text-slate-500">Пароль, промокод и реферальная ссылка создаются сами. Бонус: 30% от первой оплаты клиента и 10% от каждого продления.</p>
      </Card>

      {data.sellers.map((s) => (
        <SellerCard key={s.id} s={s} data={data} busy={busy} run={run} onPassword={(login, password) => setSecret({ name: s.name, login, password })} />
      ))}

      {unassigned.length > 0 && (
        <Card className="p-4">
          <p className="text-sm font-semibold text-slate-900">Клиенты без продавца: {unassigned.length}</p>
          <p className="text-xs text-slate-500">Закрепите клиента за продавцом — бонус пойдёт с его следующих оплат (прошлые платежи не меняются).</p>
          <ul className="mt-2 divide-y divide-slate-100">
            {unassigned.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
                <span>{c.name}</span>
                <AssignSelect sellers={data.sellers} onPick={(sellerId) => run(c.id, { action: "assign", company_id: c.id, seller_id: sellerId })} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function SellerCard({
  s,
  data,
  busy,
  run,
  onPassword,
}: {
  s: SellerRow;
  data: FinanceData;
  busy: string;
  run: (key: string, body: Record<string, unknown>) => Promise<any>;
  onPassword: (login: string, password: string) => void;
}) {
  const clients = data.companies.filter((c) => c.seller_id === s.id);
  return (
    <Card className={cn("p-4", !s.is_active && "opacity-60")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-semibold text-slate-900">
            {s.name} <span className="text-sm font-normal text-slate-500">· {s.login}</span>
          </p>
          <p className="text-xs text-slate-500">
            {s.phone ? `${s.phone} · ` : ""}промокод <b className="font-mono">{s.code}</b> · клиентов: {s.clients}
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-1 text-xs text-slate-500">
            <span className="font-mono">{s.link}</span>
            <CopyButton text={s.link} />
          </p>
          <p className="mt-1 text-xs text-slate-600">
            Этот месяц: продажи {s.month.first.count} ({money(s.month.first.sum)}), продления {s.month.renewal.count} ({money(s.month.renewal.sum)}), бонус <b>{money(s.month.bonus)}</b>
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <Switch checked={s.is_active} disabled={busy === s.id} onCheckedChange={(on) => run(s.id, { action: "update", id: s.id, is_active: on })} />
            {s.is_active ? "Работает" : "Отключён"}
          </label>
          <Button
            size="sm"
            variant="outline"
            disabled={busy === `pw-${s.id}`}
            onClick={async () => {
              if (!window.confirm(`Выдать ${s.name} новый пароль? Старый перестанет работать.`)) return;
              const d = await run(`pw-${s.id}`, { action: "password", id: s.id });
              if (d) onPassword(d.login, d.password);
            }}
          >
            <KeyRound className="h-3.5 w-3.5" /> Новый пароль
          </Button>
        </div>
      </div>
      <div className="mt-3 border-t border-slate-100 pt-3">
        {!clients.length ? (
          <p className="text-sm text-slate-400">Клиентов пока нет.</p>
        ) : (
          <ul className="space-y-1">
            {clients.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>
                  {c.name}
                  {c.plan ? <span className="text-xs text-slate-400"> · {c.plan}</span> : null}
                </span>
                <span className="flex items-center gap-1">
                  <AssignSelect sellers={data.sellers.filter((x) => x.id !== s.id)} label="Передать" onPick={(sellerId) => run(c.id, { action: "assign", company_id: c.id, seller_id: sellerId })} />
                  <button
                    type="button"
                    title="Открепить от продавца"
                    className="rounded-md p-1.5 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    onClick={() => window.confirm(`Открепить «${c.name}» от ${s.name}?`) && run(c.id, { action: "assign", company_id: c.id, seller_id: null })}
                  >
                    <UserMinus className="h-3.5 w-3.5" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

function AssignSelect({ sellers, onPick, label = "Закрепить" }: { sellers: SellerRow[]; onPick: (id: string) => void; label?: string }) {
  const active = sellers.filter((s) => s.is_active);
  if (!active.length) return null;
  return (
    <Select value="" onValueChange={onPick}>
      <SelectTrigger className="h-8 w-40 text-xs">
        <span className="flex items-center gap-1 text-slate-600">
          <UserPlus className="h-3.5 w-3.5" /> {label}
        </span>
      </SelectTrigger>
      <SelectContent>
        {active.map((s) => (
          <SelectItem key={s.id} value={s.id}>
            {s.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
