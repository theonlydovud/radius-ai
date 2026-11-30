"use client";

import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ChatSession, ChatState, Message } from "@/types";
import { t } from "@/lib/i18n";

/**
 * Чаты без перезагрузки страницы: раз в POLL_MS спрашиваем сервер, что изменилось. Пока вкладка
 * скрыта, не спрашиваем; вернулись — сразу. Если изменений нет, сообщения не пересылаются.
 */
const POLL_MS = 4000;

// ---------------------------------------------------------------------
// Время сервера: по нему идёт отсчёт паузы, часы на компьютере могут спешить или отставать
// ---------------------------------------------------------------------

let clockOffset = 0;
function syncClock(now: unknown) {
  const server = typeof now === "string" ? Date.parse(now) : NaN;
  if (server) clockOffset = server - Date.now();
}

type Pausable = Pick<ChatState, "status" | "pause_until">;

/** Сколько миллисекунд осталось до конца мягкой паузы (0 — её нет). Компонент обновляется каждую секунду. */
export function usePauseLeft(session: Pausable | null | undefined) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const until = session?.status === "ai_active" && session.pause_until ? Date.parse(session.pause_until) : 0;
  useEffect(() => {
    if (until <= Date.now() + clockOffset) return;
    const timer = setInterval(() => {
      tick();
      if (until <= Date.now() + clockOffset) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  return Math.max(0, until - (Date.now() + clockOffset));
}

/** 275000 → «4:35». */
export function formatLeft(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Вызывать poll раз в POLL_MS, пока вкладка открыта, и сразу при возвращении в неё. Запросы не накладываются. */
function usePolling(poll: () => Promise<void>, enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let busy = false;
    const run = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        await poll();
      } catch {
        /* сеть моргнула — следующий опрос */
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(run, POLL_MS);
    document.addEventListener("visibilitychange", run);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [poll, enabled]);
}

const time = (iso?: string | null) => (iso ? Date.parse(iso) : 0);
const lastAt = (s: ChatSession) => time(s.last_message_at ?? s.created_at);

// ---------------------------------------------------------------------
// Список чатов
// ---------------------------------------------------------------------

/** Список чатов: новые сообщения сверху. accountId === undefined — аккаунт ещё не выбран. */
export function useChatList(accountId: string | null | undefined) {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // До какого изменения список уже загружен; пусто — база ещё без миграции, тогда не опрашиваем.
  const cursor = useRef("");
  const scope = useRef(0);

  /** Вписать изменения. Запоздавший ответ не затирает более новое состояние чата. */
  const merge = useCallback((changed: (Partial<ChatSession> & { id: string })[], add = false) => {
    if (!changed.length) return;
    setSessions((prev) => {
      const byId = new Map(prev.map((s) => [s.id, s]));
      for (const c of changed) {
        const old = byId.get(c.id);
        if (old ? time(c.updated_at) >= time(old.updated_at) : add) byId.set(c.id, { ...old, ...c } as ChatSession);
      }
      return [...byId.values()].sort((a, b) => lastAt(b) - lastAt(a));
    });
  }, []);

  const request = useCallback(
    async (since: string) => {
      const query = new URLSearchParams({ ...(accountId ? { account: accountId } : {}), ...(since ? { since } : {}) });
      const res = await fetch(`/api/sessions?${query}`, { cache: "no-store" });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? t("Не удалось загрузить."));
      syncClock(json.now);
      return (json.data ?? []) as ChatSession[];
    },
    [accountId]
  );

  const advance = (rows: ChatSession[]) => {
    for (const s of rows) if (time(s.updated_at) > time(cursor.current)) cursor.current = s.updated_at!;
  };

  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (accountId === undefined) return;
    const id = ++scope.current;
    cursor.current = "";
    setReady(false);
    setLoading(true);
    setError("");
    setSessions([]);
    request("")
      .then((rows) => {
        if (id !== scope.current) return;
        advance(rows);
        merge(rows, true);
        setReady(true);
      })
      .catch((e) => id === scope.current && setError(e?.message || t("Не удалось загрузить.")))
      .finally(() => id === scope.current && setLoading(false));
  }, [accountId, request, merge]);

  const poll = useCallback(async () => {
    const id = scope.current;
    const rows = await request(cursor.current);
    // Пока ждали ответа, выбрали другой аккаунт.
    if (id !== scope.current) return;
    advance(rows);
    merge(rows, true);
  }, [request, merge]);
  usePolling(poll, ready);

  return { sessions, loading, error, merge };
}

// ---------------------------------------------------------------------
// Открытый чат
// ---------------------------------------------------------------------

// Ссылки на файлы при каждой загрузке новые. Если их менять, картинки мигают, а голосовое
// обрывается, поэтому держим прежнюю, пока она действует (час).
const urls = new Map<string, { url: string; at: number }>();
const URL_TTL_MS = 50 * 60_000;

function keepUrls(messages: Message[]) {
  for (const m of messages) {
    for (const x of m.media ?? []) {
      if (!x.path || !x.url) continue;
      const known = urls.get(x.path);
      if (known && Date.now() - known.at < URL_TTL_MS) x.url = known.url;
      else urls.set(x.path, { url: x.url, at: Date.now() });
    }
  }
  return messages;
}

type Chat = { id: string | null; messages: Message[] | null; session: ChatState | null; error: string };

/** Переписка чата и кто его ведёт. messages === null — ещё загружается. */
export function useChat(sessionId: string | null | undefined) {
  const [chat, setChat] = useState<Chat>({ id: null, messages: null, session: null, error: "" });
  const current = useRef<{ id: string | null; sent: number; applied: number; updatedAt: string }>({ id: null, sent: 0, applied: 0, updatedAt: "" });

  const load = useCallback(async (known = "") => {
    const id = current.current.id;
    if (!id) return;
    const order = ++current.current.sent;
    const res = await fetch(`/api/messages?session_id=${id}${known ? `&known=${encodeURIComponent(known)}` : ""}`, { cache: "no-store" });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error ?? t("Не удалось загрузить переписку."));
    // Открыли другой чат, или более поздний запрос уже ответил.
    if (id !== current.current.id || order < current.current.applied) return;
    current.current.applied = order;
    syncClock(json.now);
    if (json.unchanged) return;
    current.current.updatedAt = json.session?.updated_at ?? "";
    setChat({ id, messages: keepUrls(json.data ?? []), session: json.session ?? null, error: "" });
  }, []);

  useEffect(() => {
    const id = sessionId ?? null;
    current.current = { id, sent: 0, applied: 0, updatedAt: "" };
    setChat({ id, messages: id ? null : [], session: null, error: "" });
    load().catch((e) => {
      if (current.current.id === id) setChat({ id, messages: null, session: null, error: e?.message || t("Не удалось загрузить переписку.") });
    });
  }, [sessionId, load]);

  const poll = useCallback(() => load(current.current.updatedAt), [load]);
  // Без updated_at (база ещё без миграции) каждый опрос пересылал бы всю переписку — не опрашиваем.
  usePolling(poll, Boolean(chat.session?.updated_at));

  const refresh = useCallback(() => load(), [load]);
  // Сразу после переключения в state ещё прежний чат — его не показываем.
  const fresh = chat.id === (sessionId ?? null);
  return { messages: fresh ? chat.messages : null, session: fresh ? chat.session : null, error: fresh ? chat.error : "", refresh };
}

// ---------------------------------------------------------------------
// Автопрокрутка
// ---------------------------------------------------------------------

/**
 * Переписка открывается внизу и остаётся внизу при новых сообщениях и догрузке картинок.
 * Если человек отмотал вверх и читает, не сбиваем его. ready — сообщения уже на странице.
 */
export function useStickToBottom(chatId: string | null | undefined, ready: boolean) {
  const boxRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = boxRef.current;
    const content = contentRef.current;
    if (!ready || !box || !content) return;
    let stick = true;
    const down = () => {
      if (stick) box.scrollTop = box.scrollHeight;
    };
    const onScroll = () => {
      // Скрытый блок (список на телефоне) тоже присылает событие — его размеры нулевые.
      if (box.clientHeight) stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    };
    down();
    const observer = new ResizeObserver(down);
    observer.observe(content);
    observer.observe(box);
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      box.removeEventListener("scroll", onScroll);
    };
  }, [chatId, ready]);
  return { boxRef, contentRef };
}
