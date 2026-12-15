"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

/** Общее для кабинета продавца и «Финансов»: суммы, даты, подписи. Интерфейс только на русском (внутренний). */

export const money = (n: number) => `${new Intl.NumberFormat("ru-RU").format(Math.round(n))} сум`;
export const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("ru-RU", { timeZone: "Asia/Tashkent" }) : "—");
export const dayTime = (iso: string) => new Date(iso).toLocaleString("ru-RU", { timeZone: "Asia/Tashkent", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
/** Текущий месяц по Ташкенту: «2026-12». */
export const thisMonth = () => new Date(Date.now() + 5 * 3_600_000).toISOString().slice(0, 7);
export const monthLabel = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("ru-RU", { month: "long", year: "numeric" });
/** Последние n месяцев, начиная с текущего. */
export function lastMonths(n = 12) {
  const out: string[] = [];
  let [y, m] = thisMonth().split("-").map(Number);
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m -= 1;
    if (!m) (m = 12), (y -= 1);
  }
  return out;
}

export const KIND: Record<string, { label: string; tone: string }> = {
  first: { label: "Первая оплата", tone: "bg-emerald-50 text-emerald-700" },
  renewal: { label: "Продление", tone: "bg-sky-50 text-sky-700" },
  refund: { label: "Возврат", tone: "bg-red-50 text-red-700" },
};

export const STATE: Record<string, { label: string; tone: string }> = {
  active: { label: "Активна", tone: "bg-emerald-50 text-emerald-700" },
  trial: { label: "Пробный период", tone: "bg-violet-50 text-violet-700" },
  expired: { label: "Пробный закончился", tone: "bg-slate-100 text-slate-600" },
  ended: { label: "Срок истёк", tone: "bg-amber-50 text-amber-700" },
  paused: { label: "Приостановлена", tone: "bg-sky-50 text-sky-700" },
  banned: { label: "Заблокирована", tone: "bg-red-50 text-red-700" },
};

export const INVOICE: Record<string, { label: string; tone: string }> = {
  open: { label: "Ждёт оплаты", tone: "bg-amber-50 text-amber-700" },
  paid: { label: "Оплачен", tone: "bg-emerald-50 text-emerald-700" },
  cancelled: { label: "Отменён", tone: "bg-slate-100 text-slate-500" },
};

export function Pill({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium", tone)}>{children}</span>;
}

export function CopyButton({ text, label = "Копировать", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() => navigator.clipboard?.writeText(text).then(() => {
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      })}
      className={cn("inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-900", className)}
    >
      {done ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
      {done ? "Скопировано" : label}
    </button>
  );
}

export async function call<T = any>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? { cache: "no-store" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j.error ?? "Не получилось."), { status: res.status });
  return j;
}
