"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, History, Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { t } from "@/lib/i18n";
import { cn, formatDate } from "@/lib/utils";

type Version = { id: string; created_at: string; author: string; source: "cabinet" | "claude" | "learning" | "rollback"; note: string | null };
type DiffLine = { kind: "same" | "del" | "add"; text: string };

const SOURCE: Record<Version["source"], () => string> = {
  cabinet: () => t("кабинет"),
  claude: () => t("через Claude"),
  learning: () => t("обучение"),
  rollback: () => t("откат"),
};

/** Построчное сравнение. Одинаковое начало и конец отсекаем, середину сравниваем по общей последовательности. */
function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);
  const out: DiffLine[] = a.slice(Math.max(0, start - 2), start).map((text) => ({ kind: "same", text }));

  if (x.length * y.length > 1_000_000) {
    // Роль переписали целиком: точное сравнение заняло бы слишком много памяти браузера.
    out.push(...x.map((text) => ({ kind: "del" as const, text })), ...y.map((text) => ({ kind: "add" as const, text })));
  } else {
    const len = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) len[i][j] = x[i] === y[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        out.push({ kind: "same", text: x[i] });
        i++;
        j++;
      } else if (j >= y.length || (i < x.length && len[i + 1][j] >= len[i][j + 1])) out.push({ kind: "del", text: x[i++] });
      else out.push({ kind: "add", text: y[j++] });
    }
  }
  return [...out, ...a.slice(a.length - end, a.length - end + 2).map((text) => ({ kind: "same" as const, text }))];
}

/** История «Роли ИИ»: кто, когда и откуда изменил, что именно, и откат. version — меняется после сохранения роли. */
export function VersionHistory({ botId, version, onRollback }: { botId: string; version: string; onRollback: () => void }) {
  const [items, setItems] = useState<Version[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [diff, setDiff] = useState<DiffLine[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const res = await fetch(`/api/ai-versions?bot_id=${botId}`, { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setItems(json.data);
    } catch (e: any) {
      setError(e?.message || t("Не удалось загрузить."));
    }
  }, [botId]);

  useEffect(() => {
    setOpenId(null);
    void load();
  }, [load, version]);

  useEffect(() => {
    if (!openId) return;
    let cancelled = false;
    setDiff(null);
    fetch(`/api/ai-versions?id=${openId}`, { cache: "no-store" })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error);
        if (!cancelled) setDiff(diffLines(json.data.before, json.data.after));
      })
      .catch((e) => !cancelled && setError(e?.message || t("Не удалось загрузить.")));
    return () => {
      cancelled = true;
    };
  }, [openId]);

  async function rollback(v: Version) {
    if (!window.confirm(t("Вернуть всё, как было до изменения {0}? Более поздние изменения тоже отменятся. Откат можно отменить — он появится в истории.", formatDate(v.created_at)))) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/ai-versions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: v.id }) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      setOpenId(null);
      await load();
      onRollback();
    } catch (e: any) {
      setError(e?.message || t("Не удалось откатить."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-6 max-w-4xl p-4 sm:p-5">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
        <History className="h-4 w-4 text-brand" />
        {t("История изменений")}
      </h2>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      {!items ? (
        !error && <p className="mt-2 text-sm text-slate-400">{t("Загрузка...")}</p>
      ) : items.length === 0 ? (
        <p className="mt-2 text-sm text-slate-400">{t("Изменений пока не было.")}</p>
      ) : (
        <ul className="mt-3 divide-y divide-slate-100">
          {items.map((v) => (
            <li key={v.id}>
              <button
                type="button"
                onClick={() => setOpenId(openId === v.id ? null : v.id)}
                aria-expanded={openId === v.id}
                className="flex w-full items-center justify-between gap-3 py-2.5 text-left text-sm"
              >
                <span className="min-w-0">
                  <span className="text-slate-800">
                    {formatDate(v.created_at)} · {v.author} · {SOURCE[v.source]()}
                  </span>
                  {v.note && <span className="block truncate text-xs text-slate-400">{v.note}</span>}
                </span>
                <ChevronDown className={cn("h-4 w-4 shrink-0 text-slate-400 transition-transform", openId === v.id && "rotate-180")} />
              </button>
              {openId === v.id && (
                <div className="pb-3">
                  {!diff ? (
                    <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
                  ) : (
                    <div className="thin-scroll max-h-96 overflow-auto rounded-lg border border-slate-200 font-mono text-xs leading-relaxed">
                      {diff.length === 0 && <p className="px-3 py-1 text-slate-400">{t("Текст не изменился.")}</p>}
                      {diff.map((l, i) => (
                        <p
                          key={i}
                          className={cn(
                            "whitespace-pre-wrap break-words px-3 py-0.5",
                            l.kind === "del" ? "bg-red-50 text-red-800 dark:bg-red-500/10 dark:text-red-300" : l.kind === "add" ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300" : "text-slate-500"
                          )}
                        >
                          {l.kind === "del" ? "− " : l.kind === "add" ? "+ " : "  "}
                          {l.text}
                        </p>
                      ))}
                    </div>
                  )}
                  <Button size="sm" variant="outline" className="mt-2" onClick={() => rollback(v)} disabled={busy}>
                    {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                    {t("Откатить")}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
