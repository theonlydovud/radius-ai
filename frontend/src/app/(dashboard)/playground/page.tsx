"use client";

import { useRef, useState, useEffect } from "react";
import { Send, Sparkles, RotateCcw, AlertTriangle, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { SandboxChatMessage } from "@/types";
import { cn } from "@/lib/utils";
import { t } from "@/lib/i18n";
import { AccountPicker } from "@/components/bot-selector";
import { useAccountFilter } from "@/components/account-switcher";
import { useCurrentUser } from "@/components/current-user";
import { MessageBody } from "@/components/chat-parts";

/** Vercel принимает запрос примерно до 4,48 МБ, а в нём файлы на треть больше. */
const MAX_FILES_BYTES = 3 * 1024 * 1024;

function toBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

interface DisplayMessage extends SandboxChatMessage {
  id: string;
  isError?: boolean;
  /** Названия отправленных файлов. */
  files?: string[];
}

export default function PlaygroundPage() {
  const [messages, setMessages] = useState<DisplayMessage[]>([
    {
      id: "welcome",
      role: "model",
      text: t("Здравствуйте! Это тестовая песочница ИИ-консультанта. Напишите сообщение так, как это сделал бы клиент в Instagram Direct."),
    },
  ]);
  const [input, setInput] = useState("");
  const [isTyping, setIsTyping] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [fileError, setFileError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const { company } = useCurrentUser();
  const mediaEnabled = company.settings?.flags?.media === true;
  const scrollRef = useRef<HTMLDivElement>(null);
  // Тестируется аккаунт, выбранный на этой странице (не значение из памяти браузера:
  // в одном браузере могли работать разные компании).
  const accountCtx = useAccountFilter();
  const account = accountCtx?.account ?? null;

  // Другой аккаунт — другая переписка: старые ответы не должны тянуть модель за собой.
  useEffect(() => {
    setMessages([{ id: "welcome", role: "model", text: t("Здравствуйте! Это тестовая песочница ИИ-консультанта. Напишите сообщение так, как это сделал бы клиент в Instagram Direct.") }]);
  }, [account?.id]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, isTyping]);

  async function handleSend() {
    const text = input.trim();
    if ((!text && !files.length) || isTyping || !account) return;

    const attached = files;
    const userMsg: DisplayMessage = { id: crypto.randomUUID(), role: "user", text: [text, ...attached.map((f) => `📎 ${f.name}`)].filter(Boolean).join("\n") };
    // История отправляется БЕЗ текущего сообщения — оно уже передаётся
    // отдельным полем "message". Если включить его в history тоже,
    // получится задвоенный "user"-ход подряд, из-за которого Gemini
    // теряет контекст предыдущих сообщений (см. normalizeHistory в
    // src/lib/gemini.ts — там та же защита стоит и на сервере).
    const historyForRequest = messages
      .filter((m) => m.id !== "welcome" && !m.isError)
      .map((m) => ({ role: m.role, text: m.text, media: m.media }));
    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    setInput("");
    setFiles([]);
    setFileError("");
    setIsTyping(true);

    try {
      const payload = await Promise.all(attached.map(async (f) => ({ mime: f.type, data: await toBase64(f) })));
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: text,
          history: historyForRequest,
          account_id: account?.id ?? null,
          ...(payload.length ? { files: payload } : {}),
        }),
      });

      const data = await res.json();
      // Расшифровка и разбор файлов: показываем и передаём дальше в истории.
      if (data.media?.length) setMessages((prev) => prev.map((m) => (m.id === userMsg.id ? { ...m, text: data.text, media: data.media, files: attached.map((f) => f.name) } : m)));

      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: "model",
          text: data.reply ?? data.error ?? t("Не удалось получить ответ."),
          isError: Boolean(data.rateLimited || data.error),
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          role: "model",
          text: t("Слишком большая нагрузка на сервера, повторите попытку через 1-2 минуты."),
          isError: true,
        },
      ]);
    } finally {
      setIsTyping(false);
    }
  }

  function handleReset() {
    setMessages([
      {
        id: "welcome",
        role: "model",
        text: t("Диалог очищен. Начните новую тестовую переписку."),
      },
    ]);
  }

  return (
    <div className="flex h-[calc(100dvh-6.5rem)] flex-col md:h-[calc(100vh-4rem)]">
      <div className="mb-4 flex items-start justify-between gap-3 md:mb-6">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">{t("Диалог с ИИ")}</h1>
          <p className="mt-1 text-sm text-slate-500">
            {account
              ? t("Проверка ответов бота {0}: его знания и правила, как в Instagram Direct.", account.account_name)
              : accountCtx?.ready
                ? t("Сначала подключите Instagram в «Настройках» — песочница отвечает знаниями и правилами аккаунта.")
                : t("Загрузка...")}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <AccountPicker />
          <Button variant="outline" size="sm" onClick={handleReset}>
            <RotateCcw className="h-3.5 w-3.5" />
            {t("Очистить диалог")}</Button>
        </div>
      </div>

      <Card className="flex flex-1 flex-col overflow-hidden">
        <div ref={scrollRef} className="thin-scroll flex-1 overflow-y-auto p-6">
          <div className="mx-auto flex max-w-2xl flex-col gap-4">
            {messages.map((m) => (
              <div
                key={m.id}
                className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}
              >
                <div
                  className={cn(
                    "max-w-[88%] rounded-xl px-4 py-2.5 text-sm leading-relaxed sm:max-w-[80%]",
                    m.role === "user"
                      ? "bg-brand text-white"
                      : m.isError
                      ? "flex items-start gap-2 bg-amber-50 text-amber-800"
                      : "bg-slate-100 text-slate-800"
                  )}
                >
                  {m.isError && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
                  <div className="min-w-0">
                    {m.files?.map((name, i) => (
                      <p key={i} className="truncate text-xs opacity-80">📎 {name}</p>
                    ))}
                    {m.media?.length ? <MessageBody message={m} /> : <span className="whitespace-pre-wrap">{m.text}</span>}
                  </div>
                </div>
              </div>
            ))}

            {isTyping && (
              <div className="flex justify-start">
                <div className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-4 py-3">
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-slate-400" />
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-slate-400" />
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-slate-400" />
                  <span className="ml-1 text-xs text-slate-400">{t("ИИ печатает...")}</span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="border-t border-slate-200 p-4">
          {(files.length > 0 || fileError) && (
            <div className="mx-auto mb-2 flex max-w-2xl flex-wrap items-center gap-1.5 text-xs">
              {files.map((f, i) => (
                <span key={i} className="inline-flex max-w-[14rem] items-center gap-1 rounded-md bg-slate-100 px-2 py-1 text-slate-700">
                  <span className="truncate">{f.name}</span>
                  <button type="button" onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))} aria-label={t("Убрать")}>
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              {fileError && <span className="text-red-600">{fileError}</span>}
            </div>
          )}
          <div className="mx-auto flex max-w-2xl items-center gap-2">
            {mediaEnabled ? (
              <>
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  accept="audio/*,image/*,video/*"
                  className="hidden"
                  onChange={(e) => {
                    const next = [...files, ...Array.from(e.target.files ?? [])];
                    e.target.value = "";
                    const fits = next.length <= 10 && next.reduce((n, f) => n + f.size, 0) <= MAX_FILES_BYTES;
                    setFileError(fits ? "" : t("До 10 файлов, вместе не больше 3 МБ."));
                    if (fits) setFiles(next);
                  }}
                />
                <Button type="button" variant="ghost" size="icon" onClick={() => fileRef.current?.click()} disabled={isTyping} aria-label={t("Прикрепить голосовое или фото")} title={t("Прикрепить голосовое или фото")}>
                  <Paperclip className="h-4 w-4" />
                </Button>
              </>
            ) : (
              <Sparkles className="h-4 w-4 shrink-0 text-slate-300" />
            )}
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && handleSend()}
              placeholder={t("Напишите как клиент, например: «Здравствуйте, расскажите подробнее»")}
              className="flex-1 rounded-lg border border-slate-200 bg-surface px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-brand"
            />
            <Button size="icon" onClick={handleSend} disabled={isTyping || (!input.trim() && !files.length)}>
              <Send className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
