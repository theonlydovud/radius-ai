"use client";

import { useState } from "react";
import { FileX2, Loader2, Sparkles, UserRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChatState, MediaItem, Message } from "@/types";
import { t } from "@/lib/i18n";
import { formatLeft, usePauseLeft } from "@/lib/live-chat";
import { cn } from "@/lib/utils";

/** Общее для переписок в «Истории чатов» и в карточке заявки: вложения и «Отвечает человек». */

const KIND: Record<MediaItem["kind"], () => string> = {
  voice: () => t("Голосовое"),
  image: () => t("Фото"),
  video: () => t("Видео"),
  file: () => t("Файл"),
  post: () => t("Пересланный пост"),
  story: () => t("Упоминание в сторис"),
  story_reply: () => t("Ответ на сторис"),
};

function problem(m: MediaItem) {
  if (m.status === "processing") return t("обрабатывается...");
  if (m.status === "failed") return t("не открылось");
  if (m.status === "too_long") return t("длиннее 3 минут, без расшифровки");
  // Файл есть в истории, но хранится только 30 дней.
  if (m.path && !m.url) return t("файл удалён: хранится 30 дней");
  return "";
}

/** Вложения и текст сообщения. Текст голосового — его расшифровка: менеджер читает, не слушая. */
export function MessageBody({ message }: { message: Pick<Message, "text" | "media"> }) {
  const media = message.media ?? [];
  return (
    <>
      {media.map((m, i) => {
        const note = problem(m);
        return (
          <div key={i} className="mb-1.5">
            {m.kind !== "image" && <p className="text-[11px] opacity-70">{KIND[m.kind]()}</p>}
            {m.url && m.kind === "voice" && <audio controls preload="none" src={m.url} className="h-9 w-56 max-w-full" />}
            {m.url && m.kind !== "voice" && (
              <a href={m.url} target="_blank" rel="noreferrer">
                {/* Ссылка временная и из закрытого хранилища: next/image её кэшировал бы. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={m.url} alt={m.text || KIND[m.kind]()} loading="lazy" className="max-h-56 max-w-full rounded-lg" />
              </a>
            )}
            {note && (
              <p className="flex items-center gap-1 text-xs opacity-80">
                <FileX2 className="h-3.5 w-3.5 shrink-0" />
                {m.kind === "image" ? `${KIND.image()}: ${note}` : note}
              </p>
            )}
            {m.caption && <p className="text-xs opacity-80">{m.caption}</p>}
          </div>
        );
      })}
      {message.text && media.some((m) => m.kind === "voice" && m.status === "ok") && <p className="text-[11px] opacity-70">{t("Расшифровка")}</p>}
      {message.text && <p className="whitespace-pre-wrap break-words">{message.text}</p>}
    </>
  );
}

/** «из CRM: Жасур» / «из Instagram». Пусто — источник неизвестен (старые диалоги). */
export function humanSource(s: Pick<ChatState, "paused_by" | "paused_name">) {
  if (s.paused_by === "instagram") return t("из Instagram");
  if (s.paused_by === "crm") return s.paused_name ? t("из CRM: {0}", s.paused_name) : t("из CRM");
  return "";
}

/**
 * Метка мягкой паузы с обратным отсчётом. Отдельный компонент: каждую секунду перерисовывается
 * только она, а не весь список. Паузы нет или она закончилась — показывает children.
 */
export function PauseCountdown({ session, children = null }: { session: Pick<ChatState, "status" | "pause_until">; children?: React.ReactNode }) {
  const left = usePauseLeft(session);
  return <>{left > 0 ? <span className="tabular-nums">{t("Отвечает человек · ИИ вернётся через {0}", formatLeft(left))}</span> : children}</>;
}

/** Полоса над перепиской: мягкая пауза с отсчётом или перехваченный диалог с кнопкой «Вернуть ИИ». */
export function PauseBar({ session, onResumed, className }: { session: ChatState | null; onResumed: () => void; className?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const left = usePauseLeft(session);
  const taken = session?.status === "manager_takeover";
  if (!session || (!taken && !left)) return null;

  async function resume() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/messages/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: session!.id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      onResumed();
    } catch (e: any) {
      setError(e?.message || t("Не удалось вернуть ИИ."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-2 bg-orange-50 px-4 py-2 text-xs text-orange-900 dark:bg-orange-500/10 dark:text-orange-200", className)}>
      <div className="min-w-0">
        <p className="flex items-center gap-1.5 font-medium">
          <UserRound className="h-3.5 w-3.5 shrink-0" />
          {taken ? [t("Перехвачено"), humanSource(session)].filter(Boolean).join(" · ") : <PauseCountdown session={session} />}
        </p>
        <p className="opacity-80">{taken ? t("ИИ молчит, пока вы его не вернёте.") : [humanSource(session), t("новое сообщение человека начнёт отсчёт заново")].filter(Boolean).join(" · ")}</p>
        {error && <p className="text-red-600">{error}</p>}
      </div>
      {taken && (
        <Button size="sm" variant="outline" onClick={resume} disabled={busy}>
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
          {t("Вернуть ИИ")}
        </Button>
      )}
    </div>
  );
}
