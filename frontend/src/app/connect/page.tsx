"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, Building2, Check, Loader2 } from "lucide-react";
import { AuthShell } from "@/components/auth-shell";
import { Button } from "@/components/ui/button";
import { fetchSession, logout } from "@/components/current-user";
import { t } from "@/lib/i18n";

/**
 * Страница согласия OAuth: сюда Claude отправляет руководителя при подключении коннектора.
 * Вход → проверить кабинет → «Разрешить» → возврат в Claude с одноразовым кодом.
 * Параметры проверяет backend (routes/mcp-oauth.ts), адрес возврата тоже берём только из его ответа.
 */

type Info = { client: string; host: string; company: string; user: string; leads: boolean };

function Connect() {
  const router = useRouter();
  const query = useSearchParams().toString();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const here = encodeURIComponent(`/connect?${query}`);
      const s = await fetchSession();
      if (cancelled) return;
      if (s.replaced) return router.replace(`/login?replaced=1&next=${here}`);
      if (!s.company && s.platform) throw new Error(t("Сначала откройте нужную компанию в панели владельца, затем снова нажмите «Подключить» в Claude."));
      if (!s.company) return router.replace(`/login?next=${here}`);
      if (!s.user) return router.replace(`/select?next=${here}`);
      if (s.user.role !== "owner") throw new Error(t("Подключить Claude может только руководитель."));
      const res = await fetch(`/api/mcp-connect?${query}`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? t("Сервер недоступен."));
      if (!cancelled) setInfo(json.data);
    })().catch((e) => !cancelled && setError(e?.message || t("Сервер недоступен.")));
    return () => {
      cancelled = true;
    };
  }, [query, router]);

  async function answer(allow: boolean) {
    setBusy(allow ? "allow" : "deny");
    setError("");
    try {
      const res = await fetch("/api/mcp-connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allow, params: Object.fromEntries(new URLSearchParams(query)) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      window.location.assign(json.data.redirect);
    } catch (e: any) {
      setError(e?.message || t("Не удалось подключить."));
      setBusy(null);
    }
  }

  return (
    <div className="rounded-2xl border border-white/60 bg-surface/80 p-6 shadow-[0_20px_60px_-20px_rgba(91,76,237,0.25)] backdrop-blur-xl sm:p-8">
      <h1 className="text-xl font-semibold tracking-tight text-slate-900">{t("Подключить к DexaAI")}</h1>
      {!info ? (
        error ? (
          <div className="mt-4 space-y-4">
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
            <button type="button" onClick={() => logout("all")} className="text-sm font-medium text-brand hover:underline">
              {t("Войти в другой кабинет")}
            </button>
          </div>
        ) : (
          <p className="mt-4 flex items-center gap-2 text-sm text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin" /> {t("Загрузка...")}
          </p>
        )
      ) : (
        <div className="mt-4 space-y-4 text-sm">
          <p className="text-slate-600">{t("{0} ({1}) просит доступ к кабинету:", info.client, info.host)}</p>
          <div className="flex items-center gap-3 rounded-xl border border-slate-200 p-3">
            <Building2 className="h-5 w-5 shrink-0 text-brand" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-slate-900">{info.company}</p>
              <p className="truncate text-xs text-slate-500">{info.user}</p>
            </div>
            <button type="button" onClick={() => logout("all")} disabled={busy !== null} className="shrink-0 text-xs font-medium text-brand hover:underline">
              {t("Другой кабинет")}
            </button>
          </div>

          <ul className="list-disc space-y-1 pl-5 text-slate-600">
            <li>{t("Менять бота, настройки компании и менеджеров. Изменения бота можно откатить.")}</li>
            {info.leads && <li>{t("Создавать, менять и удалять заявки, читать чаты, отвечать клиентам и смотреть статистику.")}</li>}
          </ul>
          <p className="text-slate-500">{t("Менять тариф, подключать Instagram и открывать другие кабинеты Claude не сможет.")}</p>
          <p className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {info.leads ? t("Ваш Claude получит доступ к перепискам и заявкам и сможет писать клиентам от имени компании.") : t("Настройки бота и предложения «Обучения» будут доступны в вашем Claude.")}{" "}
              {t("Разрешайте, только если сами начали подключение.")}
            </span>
          </p>

          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-700">
              {error}
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <Button variant="outline" className="h-11" onClick={() => answer(false)} disabled={busy !== null}>
              {busy === "deny" && <Loader2 className="h-4 w-4 animate-spin" />}
              {t("Отмена")}
            </Button>
            <Button className="h-11" onClick={() => answer(true)} disabled={busy !== null}>
              {busy === "allow" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
              {t("Разрешить")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ConnectPage() {
  return (
    <AuthShell footer="© 2026 DexaAI">
      <Suspense>
        <Connect />
      </Suspense>
    </AuthShell>
  );
}
