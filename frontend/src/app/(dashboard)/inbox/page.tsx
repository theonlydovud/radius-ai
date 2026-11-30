"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Instagram, Send as TelegramIcon, UserCog, Inbox as InboxIcon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { useAccountId } from "@/components/account-switcher";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn, dayKey, formatDate, formatDay, formatTime } from "@/lib/utils";
import type { ChatSession, SessionStatus } from "@/types";
import { humanSource, MessageBody, PauseBar, PauseCountdown } from "@/components/chat-parts";
import { useChat, useChatList, usePauseLeft, useStickToBottom } from "@/lib/live-chat";
import { t } from "@/lib/i18n";

const STATUS_LABEL: Record<SessionStatus, string> = {
  get ai_active() { return t("Ведёт ИИ"); },
  get manager_takeover() { return t("Перехвачено"); },
  get closed() { return t("Закрыт"); },
};

const STATUS_VARIANT: Record<SessionStatus, "accent" | "warning" | "secondary"> = {
  ai_active: "accent",
  manager_takeover: "warning",
  closed: "secondary",
};

/** Метка чата в списке: мягкая пауза с отсчётом или статус. */
function ChatBadge({ chat }: { chat: ChatSession }) {
  const paused = usePauseLeft(chat) > 0;
  return (
    <Badge variant={paused ? "warning" : STATUS_VARIANT[chat.status]} className="mt-1.5">
      <PauseCountdown session={chat}>{STATUS_LABEL[chat.status]}</PauseCountdown>
    </Badge>
  );
}

export default function InboxPage() {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [takeoverError, setTakeoverError] = useState("");
  // Телефон: показываем либо список диалогов, либо открытую переписку.
  const [mobileChat, setMobileChat] = useState(false);

  // Диалоги выбранного Instagram-аккаунта (переключатель внизу меню), новые сообщения сверху.
  const { sessions, loading: loadingSessions, error: listError, merge } = useChatList(useAccountId());

  // Открытый чат не меняется, когда другой поднимается наверх. Пока ничего не выбрано, открываем первый и запоминаем его.
  const active = sessions.find((s) => s.id === pickedId);
  const firstId = sessions[0]?.id ?? null;
  useEffect(() => {
    if (!active && !loadingSessions) setPickedId(firstId);
  }, [active, loadingSessions, firstId]);
  const activeId = active?.id ?? null;

  const { messages, session, error: chatError, refresh } = useChat(activeId);
  const { boxRef, contentRef } = useStickToBottom(activeId, messages !== null);

  // Переписка обновилась раньше списка — метка в списке меняется вместе с полосой в чате.
  useEffect(() => {
    if (session) merge([session]);
  }, [session, merge]);
  useEffect(() => setTakeoverError(""), [activeId]);

  async function handleTakeover(chat: ChatSession) {
    setTakeoverError("");
    try {
      const res = await fetch(`/api/sessions/${chat.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "manager_takeover" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      merge([json.data]);
      await refresh().catch(() => {});
    } catch (e: any) {
      setTakeoverError(e?.message || t("Не удалось перехватить диалог."));
    }
  }

  return (
    <div>
      <div className={cn("mb-6", mobileChat && "hidden md:block")}>
        <h1 className="text-lg font-semibold text-slate-900">{t("История чатов")}</h1>
        <p className="mt-1 text-sm text-slate-500">
          {t("Все диалоги клиентов с ИИ. Перехватите диалог, чтобы ответить лично.")}</p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[320px_1fr]">
        <Card
          className={cn(
            "flex max-h-[calc(100dvh-12rem)] flex-col overflow-hidden md:max-h-[calc(100vh-14rem)]",
            mobileChat && "hidden md:flex"
          )}
        >
          <div className="thin-scroll flex-1 overflow-y-auto">
            {loadingSessions ? (
              <p className="p-5 text-sm text-slate-400">{t("Загрузка...")}</p>
            ) : listError ? (
              <p className="p-5 text-sm text-red-600">{listError}</p>
            ) : sessions.length === 0 ? (
              <div className="flex flex-col items-center gap-2 p-10 text-center">
                <InboxIcon className="h-5 w-5 text-slate-300" />
                <p className="text-sm text-slate-400">{t("Диалогов пока нет.")}</p>
              </div>
            ) : (
              sessions.map((s) => (
                <button
                  key={s.id}
                  onClick={() => {
                    setPickedId(s.id);
                    setMobileChat(true);
                  }}
                  className={cn(
                    "flex w-full items-start gap-3 border-b border-slate-100 p-4 text-left transition-colors hover:bg-slate-50",
                    activeId === s.id && "bg-slate-50"
                  )}
                >
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-soft">
                    {s.accounts?.platform === "telegram" ? (
                      <TelegramIcon className="h-4 w-4 text-brand" />
                    ) : (
                      <Instagram className="h-4 w-4 text-brand" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm font-medium text-slate-800">{s.client_name}</p>
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">{formatDate(s.last_message_at ?? s.created_at)}</p>
                    <ChatBadge chat={s} />
                  </div>
                </button>
              ))
            )}
          </div>
        </Card>

        <Card
          className={cn(
            "flex h-[calc(100dvh-6.5rem)] flex-col overflow-hidden md:h-auto md:max-h-[calc(100vh-14rem)]",
            !mobileChat && "hidden md:flex"
          )}
        >
          {!active ? (
            <div className="flex flex-1 items-center justify-center text-sm text-slate-400">
              {t("Выберите диалог слева")}</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 p-3 sm:p-4">
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setMobileChat(false)}
                    className="-ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 md:hidden"
                    aria-label={t("Назад к списку")}
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </button>
                  <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-slate-900">{active.client_name}</p>
                  <p className="text-xs text-slate-400">
                    {active.accounts?.platform === "telegram" ? "Telegram" : "Instagram Direct"} ·{" "}
                    {active.accounts?.account_name}
                  </p>
                  </div>
                </div>
                {active.status !== "manager_takeover" && (
                  <Button size="sm" variant="outline" onClick={() => handleTakeover(active)}>
                    <UserCog className="h-3.5 w-3.5" />
                    {t("Перехватить диалог")}
                  </Button>
                )}
              </div>
              <PauseBar key={active.id} session={session} onResumed={() => void refresh().catch(() => {})} />
              {takeoverError && <p className="px-4 py-2 text-xs text-red-600">{takeoverError}</p>}

              <div ref={boxRef} className="thin-scroll flex-1 overflow-y-auto p-3 sm:p-5">
                {chatError ? (
                  <p className="text-sm text-red-600">{chatError}</p>
                ) : !messages ? (
                  <p className="text-sm text-slate-400">{t("Загрузка сообщений...")}</p>
                ) : (
                  <div ref={contentRef} className="flex flex-col gap-3">
                    {messages.map((m, i) => {
                      const mine = m.sender !== "user";
                      const newDay = i === 0 || dayKey(messages[i - 1].created_at) !== dayKey(m.created_at);
                      return (
                        <div key={m.id} className="flex flex-col gap-3">
                          {newDay && (
                            <div className="flex justify-center">
                              <span className="rounded-full bg-slate-100 px-3 py-0.5 text-[11px] text-slate-500">
                                {formatDay(m.created_at)}
                              </span>
                            </div>
                          )}
                          <div className={cn("flex flex-col", mine ? "items-end" : "items-start")}>
                            <div
                              className={cn(
                                "max-w-[85%] break-words rounded-xl px-4 py-2 text-sm sm:max-w-[75%]",
                                m.sender === "user"
                                  ? "bg-slate-100 text-slate-800"
                                  : m.sender === "manager"
                                  ? "bg-orange-50 text-orange-900 dark:bg-orange-500/10 dark:text-orange-200"
                                  : "bg-brand text-white"
                              )}
                            >
                              <MessageBody message={m} />
                            </div>
                            <span className="mt-1 px-1 text-[11px] tabular-nums text-slate-400">
                              {m.sender === "manager"
                                ? m.source
                                  ? `${humanSource({ paused_by: m.source, paused_name: m.author })} · `
                                  : t("Менеджер · ")
                                : m.sender === "ai"
                                ? t("ИИ · ")
                                : ""}
                              {formatTime(m.created_at)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
