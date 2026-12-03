"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Copy, Loader2, Plug, Unplug } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCurrentUser } from "@/components/current-user";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/utils";

type Data = {
  url: string;
  /** Заявки, чаты и статистика в Claude — функция тарифа (Pro). */
  leads: boolean;
  /** Их отключил владелец платформы — предлагать тариф Pro не нужно. */
  leads_off?: boolean;
  apps: { id: string; client_name: string; user_name: string; created_at: string; last_used_at: string | null }[];
  log: { id: string; created_at: string; user_name: string; tool: string; ok: boolean; change: string | null }[];
};

/** «Настройки → Подключения»: адрес для Claude, инструкция, подключённые приложения и журнал действий. */
export function McpConnectorCard() {
  const { company } = useCurrentUser();
  const enabled = company.settings?.flags?.mcp === true;
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/mcp-connections", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setData(json.data);
    } catch (e: any) {
      setNotice({ ok: false, text: e?.message || t("Не удалось загрузить.") });
    }
  }, []);

  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);

  if (!enabled) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(data!.url);
      setNotice({ ok: true, text: t("Скопировано.") });
    } catch {
      setNotice({ ok: false, text: t("Не удалось скопировать — выделите адрес вручную.") });
    }
  }

  async function disconnect(id: string) {
    if (!window.confirm(t("Отключить? Claude сразу потеряет доступ к кабинету."))) return;
    setBusy(id);
    setNotice(null);
    try {
      const res = await fetch(`/api/mcp-connections?id=${id}`, { method: "DELETE" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      await load();
    } catch (e: any) {
      setNotice({ ok: false, text: e?.message || t("Не удалось отключить.") });
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="mb-6 max-w-2xl">
      <CardHeader className="flex-row items-center gap-3 space-y-0">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-soft">
          <Plug className="h-4 w-4 text-brand" />
        </div>
        <div>
          <CardTitle>{t("Подключения: Claude")}</CardTitle>
          <p className="text-xs text-slate-400">
            {data?.leads_off
              ? t("Управляйте настройками бота из своего Claude.")
              : data && !data.leads
              ? t("Управляйте настройками бота из своего Claude. Заявки, чаты и статистика — на тарифе Pro.")
              : t("Управляйте ботом, заявками и чатами из своего Claude.")}
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {!data ? (
          !notice && <p className="text-sm text-slate-400">{t("Загрузка...")}</p>
        ) : (
          <>
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-slate-600">{t("Адрес для подключения")}</p>
              <div className="flex gap-2">
                <Input readOnly value={data.url} className="font-mono text-xs" onFocus={(e) => e.target.select()} />
                <Button type="button" variant="outline" size="sm" onClick={copy} aria-label={t("Скопировать")}>
                  <Copy className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            <div className="rounded-lg bg-slate-50 p-3 text-xs leading-5 text-slate-600">
              <p className="font-medium text-slate-800">{t("Как подключить Claude")}</p>
              <ol className="mt-1 list-decimal space-y-1 pl-4">
                <li>{t("В настройках Claude откройте раздел коннекторов (Connectors) и добавьте свой коннектор.")}</li>
                <li>{t("Вставьте адрес выше и нажмите «Подключить» (Connect).")}</li>
                <li>{t("Откроется DexaAI: войдите как руководитель, проверьте кабинет и нажмите «Разрешить».")}</li>
              </ol>
            </div>

            <p className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {data.leads ? t("Ваш Claude получит доступ к перепискам и заявкам и сможет писать клиентам от имени компании.") : t("Настройки бота и предложения «Обучения» будут доступны в вашем Claude.")}
            </p>

            <div>
              <p className="text-xs font-medium text-slate-600">{t("Подключённые приложения")}</p>
              {data.apps.length === 0 ? (
                <p className="mt-1 text-xs text-slate-400">{t("Пока ничего не подключено.")}</p>
              ) : (
                <ul className="mt-1 divide-y divide-slate-100">
                  {data.apps.map((a) => (
                    <li key={a.id} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0 text-xs text-slate-400">
                        <p className="truncate text-sm text-slate-800">
                          {a.client_name} · {a.user_name}
                        </p>
                        {t("Подключено {0}", formatDate(a.created_at))}
                        {a.last_used_at ? ` · ${t("последний раз {0}", formatDate(a.last_used_at))}` : ""}
                      </div>
                      <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => disconnect(a.id)}>
                        {busy === a.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Unplug className="h-3.5 w-3.5" />}
                        {t("Отключить")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {data.log.length > 0 && (
              <details>
                <summary className="cursor-pointer text-xs font-medium text-slate-600">{t("Журнал действий")}</summary>
                <ul className="thin-scroll mt-2 max-h-72 space-y-2 overflow-y-auto">
                  {data.log.map((l) => (
                    <li key={l.id} className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
                      <p>
                        {formatDate(l.created_at)} · {l.user_name} · <span className="font-mono">{l.tool}</span>
                        {!l.ok && <span className="text-red-600"> · {t("ошибка")}</span>}
                      </p>
                      {l.change && <p className="mt-1 whitespace-pre-wrap break-words text-slate-500">{l.change}</p>}
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
        {notice && <p className={notice.ok ? "text-xs text-emerald-600" : "text-xs text-red-600"}>{notice.text}</p>}
      </CardContent>
    </Card>
  );
}
