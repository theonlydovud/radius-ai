"use client";

import { useState } from "react";
import { Check, Loader2, PauseCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useCurrentUser } from "@/components/current-user";
import { t } from "@/lib/i18n";

/** «Настройки»: сколько минут человек должен молчать, чтобы ИИ продолжил переписку. */
export function PauseSettingsCard() {
  const { company, updateSettings } = useCurrentUser();
  const saved = company.settings?.pause?.minutes ?? 10;
  const [minutes, setMinutes] = useState(String(saved));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  if (company.settings?.flags?.human_pause !== true) return null;

  const value = Number(minutes);
  const valid = Number.isInteger(value) && value >= 1 && value <= 60;

  async function save() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetch("/api/settings/company", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pause: { minutes: value } }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      updateSettings(json.data.settings);
      setNotice({ ok: true, text: t("Сохранено") });
    } catch (e: any) {
      setNotice({ ok: false, text: e?.message || t("Не удалось сохранить.") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mb-6 max-w-2xl">
      <CardHeader className="flex-row items-center gap-3 space-y-0">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-soft">
          <PauseCircle className="h-4 w-4 text-brand" />
        </div>
        <div>
          <CardTitle>{t("Пауза ИИ, когда отвечает человек")}</CardTitle>
          <p className="text-xs text-slate-400">{t("Вы ответили клиенту из Instagram или CRM — ИИ в этом чате замолкает.")}</p>
        </div>
      </CardHeader>
      <CardContent>
        <Label htmlFor="pause-minutes">{t("Через сколько минут после последнего сообщения человека ИИ продолжит")}</Label>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <Input id="pause-minutes" type="number" min={1} max={60} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="w-28" />
          <Button size="sm" onClick={save} disabled={busy || !valid || value === saved}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            {t("Сохранить")}
          </Button>
          {notice && <span className={notice.ok ? "text-xs text-emerald-600" : "text-xs text-red-600"}>{notice.text}</span>}
        </div>
        <p className="mt-2 text-xs text-slate-400">
          {valid
            ? t("Каждое ваше сообщение начинает отсчёт заново, сообщения клиента — нет. Если ведёте сделку сами, нажмите «Перехватить диалог»: ИИ будет молчать, пока вы его не вернёте.")
            : t("От 1 до 60 минут.")}
        </p>
      </CardContent>
    </Card>
  );
}
