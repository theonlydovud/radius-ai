"use client";

import { useCallback, useRef, useState } from "react";
import { FileText, Loader2, Paperclip, X } from "lucide-react";
import { useCurrentUser } from "@/components/current-user";
import { fileUrl, formatSize, prepareFile, uploadFile } from "@/lib/upload";
import type { Lead, LeadFile } from "@/types";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** Файлы включены для компании (владелец платформы может их выключить). Так — для ИИ-ассистента: он файлы не хранит. */
export function useFilesEnabled() {
  return useCurrentUser().company.settings?.flags?.files !== false;
}

/** Файлы в заявках: ещё нужно подключённое хранилище. */
export function useLeadFilesEnabled() {
  const { company } = useCurrentUser();
  return company.settings?.flags?.files !== false && company.files_storage === true;
}

/** Кнопка «Прикрепить»: выбрать один или несколько файлов. */
export function AttachButton({ onFiles, disabled, className, label = true }: { onFiles: (files: File[]) => void; disabled?: boolean; className?: string; label?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => input.current?.click()}
        title={t("Прикрепить файл (до 4,4 МБ)")}
        aria-label={t("Прикрепить файл (до 4,4 МБ)")}
        className={cn("inline-flex items-center gap-1.5 rounded-lg text-xs text-slate-500 hover:text-brand disabled:opacity-50", className)}
      >
        <Paperclip className="h-3.5 w-3.5" />
        {label && t("Прикрепить файл")}
      </button>
    </>
  );
}

type Item = { key: string; name: string; size: number; status: "uploading" | "done" | "error"; error?: string; receipt?: string };

/** Загрузка файлов, которые потом прикрепятся к заявке вместе с формой. */
export function useUploads() {
  const [items, setItems] = useState<Item[]>([]);
  const add = useCallback(async (files: File[]) => {
    await Promise.all(
      files.map(async (raw) => {
        const key = `${Date.now()}-${Math.random()}`;
        setItems((prev) => [...prev, { key, name: raw.name, size: raw.size, status: "uploading" }]);
        const set = (patch: Partial<Item>) => setItems((prev) => prev.map((x) => (x.key === key ? { ...x, ...patch } : x)));
        try {
          const file = await prepareFile(raw);
          const r = await uploadFile(file);
          set({ status: "done", receipt: r.receipt, size: r.file.size, name: r.file.name });
        } catch (e: any) {
          set({ status: "error", error: e?.message ?? t("Не удалось загрузить файл.") });
        }
      })
    );
  }, []);
  return {
    items,
    add,
    remove: (key: string) => setItems((prev) => prev.filter((x) => x.key !== key)),
    reset: () => setItems([]),
    receipts: items.filter((x) => x.status === "done").map((x) => x.receipt!),
    busy: items.some((x) => x.status === "uploading"),
  };
}

/** Выбранные файлы с прогрессом и ошибками. */
export function UploadList({ items, onRemove }: { items: Item[]; onRemove: (key: string) => void }) {
  if (!items.length) return null;
  return (
    <ul className="space-y-1">
      {items.map((x) => (
        <li key={x.key} className={cn("flex items-center gap-2 rounded-lg px-2 py-1 text-xs", x.status === "error" ? "bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300" : "bg-slate-50 text-slate-700")}>
          {x.status === "uploading" ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <FileText className="h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">{x.status === "error" ? x.error : x.name}</span>
          {x.status !== "error" && <span className="shrink-0 tabular-nums text-slate-400">{formatSize(x.size)}</span>}
          <button type="button" onClick={() => onRemove(x.key)} aria-label={t("Убрать")} className="shrink-0 text-slate-400 hover:text-red-500">
            <X className="h-3.5 w-3.5" />
          </button>
        </li>
      ))}
    </ul>
  );
}

const isImage = (f: LeadFile) => /^image\/(jpeg|png|gif|webp)$/.test(f.mime);

/** Файлы в карточке заявки: открыть, добавить, убрать. onPatch — изменить заявку (PATCH /api/leads/:id). */
export function LeadFiles({ lead, onPatch, className }: { lead: Lead; onPatch: (body: Record<string, unknown>) => Promise<void>; className?: string }) {
  const enabled = useLeadFilesEnabled();
  const files = lead.collected_data?.files ?? [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (!enabled && !files.length) return null;

  async function add(picked: File[]) {
    setBusy(true);
    setError("");
    const receipts: string[] = [];
    const failed: string[] = [];
    for (const raw of picked) {
      try {
        receipts.push((await uploadFile(await prepareFile(raw))).receipt);
      } catch (e: any) {
        failed.push(e?.message ?? t("Не удалось загрузить «{0}».", raw.name));
      }
    }
    if (receipts.length) await onPatch({ files_add: receipts });
    setError(failed.join(" "));
    setBusy(false);
  }

  async function remove(f: LeadFile) {
    if (!window.confirm(t("Убрать файл «{0}» из заявки?", f.name))) return;
    setBusy(true);
    await onPatch({ files_remove: [f.id] });
    setBusy(false);
  }

  return (
    <div className={cn("space-y-1.5", className)}>
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {files.map((f) => (
            <li key={f.id} className="group relative">
              <a
                href={fileUrl(lead.id, f.id)}
                target="_blank"
                rel="noreferrer"
                title={`${f.name} · ${formatSize(f.size)}`}
                className="flex h-12 max-w-[11rem] items-center gap-2 overflow-hidden rounded-lg border border-slate-200 bg-surface pr-2 text-xs text-slate-700 hover:border-brand/50"
              >
                {isImage(f) ? (
                  // Временная картинка из нашего API, оптимизатор next/image здесь не нужен.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={fileUrl(lead.id, f.id)} alt={f.name} loading="lazy" className="h-12 w-12 shrink-0 object-cover" />
                ) : (
                  <span className="flex h-12 w-10 shrink-0 items-center justify-center bg-slate-50 text-slate-400">
                    <FileText className="h-4 w-4" />
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block truncate">{f.name}</span>
                  <span className="block text-[10px] text-slate-400">{formatSize(f.size)}</span>
                </span>
              </a>
              {enabled && (
                <button
                  type="button"
                  onClick={() => remove(f)}
                  disabled={busy}
                  aria-label={t("Убрать файл «{0}» из заявки?", f.name)}
                  className="absolute -right-1.5 -top-1.5 hidden h-5 w-5 items-center justify-center rounded-full border border-slate-200 bg-surface text-slate-400 shadow-sm hover:text-red-500 group-hover:flex"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {enabled && (
        <div className="flex items-center gap-2">
          {busy ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {t("Загрузка...")}
            </span>
          ) : (
            <AttachButton onFiles={add} />
          )}
        </div>
      )}
      {error && <p className="text-xs text-red-600">{error}</p>}
    </div>
  );
}
