"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Loader2, Printer } from "lucide-react";
import { DexaLogo } from "@/components/brand/dexa-logo";
import { Button } from "@/components/ui/button";
import { day, money } from "@/components/finance/shared";

/** Счёт на оплату по секретной ссылке dexa.uz/invoice/<token>: без входа, можно распечатать. */

type Invoice = {
  number: number;
  company: string | null;
  plan: string;
  months: number;
  amount: number;
  status: "open" | "paid" | "cancelled";
  created_at: string;
  closed_at: string | null;
  note: string | null;
  details: string;
  seller: { name: string; phone: string | null } | null;
};

export default function InvoicePage({ params }: { params: { token: string } }) {
  const [inv, setInv] = useState<Invoice | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(`/api/invoice/${encodeURIComponent(params.token)}`, { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error ?? "Счёт не найден.");
        setInv(j.data);
      })
      .catch((e) => setError(e.message));
  }, [params.token]);

  return (
    <div className="min-h-screen bg-slate-50 px-4 py-10 print:bg-white print:py-0">
      <div className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm print:border-0 print:shadow-none sm:p-8">
        <div className="flex items-center justify-between">
          <DexaLogo size={28} />
          {inv && (
            <Button size="sm" variant="outline" className="print:hidden" onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" /> Распечатать
            </Button>
          )}
        </div>
        {error ? (
          <p className="mt-8 text-sm text-red-600">{error}</p>
        ) : !inv ? (
          <p className="mt-8 flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" /> Загрузка...
          </p>
        ) : (
          <>
            <h1 className="mt-6 text-xl font-semibold text-slate-900">Счёт №{inv.number}</h1>
            <p className="text-sm text-slate-500">от {day(inv.created_at)}</p>

            {inv.status === "paid" && (
              <p className="mt-4 flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
                <CheckCircle2 className="h-4 w-4" /> Оплачен {day(inv.closed_at)}. Спасибо!
              </p>
            )}
            {inv.status === "cancelled" && <p className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-600">Счёт отменён.</p>}

            <dl className="mt-6 space-y-2 text-sm">
              <Row label="Плательщик" value={inv.company ?? "—"} />
              <Row label="Услуга" value={`DexaAI — ИИ-менеджер для Instagram, тариф ${inv.plan}`} />
              <Row label="Срок" value={`${inv.months} мес.`} />
              {inv.note && <Row label="Комментарий" value={inv.note} />}
            </dl>
            <div className="mt-6 flex items-baseline justify-between border-t border-slate-200 pt-4">
              <span className="text-sm text-slate-500">К оплате</span>
              <span className="text-2xl font-semibold text-slate-900">{money(inv.amount)}</span>
            </div>

            {inv.status === "open" && (
              <div className="mt-6">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">Реквизиты для оплаты</p>
                <p className="mt-2 whitespace-pre-wrap rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-800">
                  {inv.details || "Реквизиты пришлёт ваш менеджер DexaAI."}
                </p>
                <p className="mt-2 text-xs text-slate-500">В назначении платежа укажите номер счёта: №{inv.number}.</p>
              </div>
            )}
            {inv.seller && (
              <p className="mt-6 text-sm text-slate-500">
                Ваш менеджер: <b className="text-slate-800">{inv.seller.name}</b>
                {inv.seller.phone ? `, ${inv.seller.phone}` : ""}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-slate-500">{label}</dt>
      <dd className="text-right text-slate-900">{value}</dd>
    </div>
  );
}
