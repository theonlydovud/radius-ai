"use client";

import { useEffect, useState } from "react";
import { Check, ExternalLink, Loader2, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";

type Tester = { needed: boolean; username: string | null; requested_at: string | null };

/**
 * Пока приложение Meta не опубликовано, подключиться может только Instagram-тестер.
 * Шаг 1 — заявка (@username уходит владельцу DexaAI), шаг 2 — принять приглашение в Instagram,
 * шаг 3 — обычная кнопка «Войти через Instagram» в окне. Ничего не показывает, если шаг не нужен.
 */
export function InstagramTesterStep() {
  const [state, setState] = useState<Tester | null>(null);
  const [username, setUsername] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/instagram/tester", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => json?.data && setState(json.data))
      .catch(() => {});
  }, []);

  if (!state?.needed) return null;

  async function submit() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/instagram/tester", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      setState(json.data);
      setEditing(false);
    } catch (e: any) {
      setError(t(e?.message || "Не удалось отправить заявку."));
    } finally {
      setBusy(false);
    }
  }

  const sent = Boolean(state.username) && !editing;

  return (
    <div className="space-y-3 rounded-lg border border-brand/20 bg-brand/5 px-3 py-3 text-sm">
      <p className="text-slate-700">{t("Пока подключение идёт в тестовом режиме Meta: сначала мы добавим ваш Instagram в тестеры.")}</p>

      <div className="space-y-1.5">
        <p className="font-medium text-slate-900">{t("1. Отправьте заявку")}</p>
        {sent ? (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-slate-600">
            <Check className="h-4 w-4 text-emerald-600" />
            {t("Заявка на @{0} отправлена.", state.username!)}
            <button type="button" onClick={() => { setUsername(state.username!); setEditing(true); }} className="text-xs font-medium text-brand hover:underline">
              {t("Изменить")}
            </button>
          </p>
        ) : (
          <div className="flex gap-2">
            <Input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && username.trim() && !busy && submit()}
              placeholder="@username"
              autoCapitalize="none"
              autoCorrect="off"
            />
            <Button size="sm" className="h-9 shrink-0" onClick={submit} disabled={busy || !username.trim()}>
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {t("Отправить")}
            </Button>
          </div>
        )}
        {error && <p className="text-xs text-red-600">{error}</p>}
      </div>

      <div className="space-y-1">
        <p className="font-medium text-slate-900">{t("2. Примите приглашение в Instagram")}</p>
        <p className="text-slate-600">{t("Когда мы добавим аккаунт, откройте Instagram → Настройки → «Приложения и сайты» → «Приглашения тестировщиков» → «Принять».")}</p>
        <a href="https://www.instagram.com/accounts/manage_access/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">
          {t("Открыть в браузере")} <ExternalLink className="h-3 w-3" />
        </a>
      </div>

      <div className="space-y-1">
        <p className="font-medium text-slate-900">{t("3. Подключите Instagram")}</p>
        <p className="text-slate-600">{t("После того как приняли приглашение, нажмите «Войти через Instagram» ниже.")}</p>
      </div>
    </div>
  );
}
