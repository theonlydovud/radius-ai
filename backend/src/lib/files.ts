import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "./supabase/server";
import { sleep } from "./background";

/**
 * Файлы, которые сотрудники прикрепляют к заявкам. Хранятся в закрытом Telegram-канале: отдельный бот
 * (TELEGRAM_FILES_BOT_TOKEN) отправляет туда файл, а у нас остаются file_id и номер сообщения.
 * Отдельный бот — чтобы проблемы с ним не задели вход и уведомления о заявках.
 *
 * Канал: TELEGRAM_FILES_CHAT_ID, а если не задан — тот, куда бота добавили администратором
 * (находим сами через getUpdates и запоминаем в app_settings.files_channel).
 *
 * Файл — не больше 4,5 МБ: столько Vercel пропускает в одном запросе, а файлы идут через наш API.
 * Ссылку Telegram на файл браузер не видит: в ней токен бота. Файлы отдаёт наш API (routes/files.ts).
 */

export const MAX_FILE_BYTES = 4_500_000;
export const MAX_FILES_PER_LEAD = 20;

/** Файл в заявке (leads.collected_data.files). */
export type StoredFile = {
  id: string;
  name: string;
  mime: string;
  size: number;
  file_id: string;
  chat_id: string;
  message_id: number;
  by: string;
  at: string;
};

export class FilesError extends Error {
  constructor(message: string, readonly status = 503) {
    super(message);
  }
}

const token = () => process.env.TELEGRAM_FILES_BOT_TOKEN?.trim() || "";
const api = (method: string) => `https://api.telegram.org/bot${token()}/${method}`;

async function call(method: string, init?: RequestInit) {
  const res = await fetch(api(method), { ...init, signal: AbortSignal.timeout(30_000) });
  const data: any = await res.json().catch(() => ({}));
  return { ok: Boolean(data.ok), result: data.result, error: String(data.description ?? `HTTP ${res.status}`), retryAfter: Number(data.parameters?.retry_after) || 0 };
}

// ---------------------------------------------------------------------
// Канал
// ---------------------------------------------------------------------

const KEY = "files_channel";
let channel: string | null = null;

async function channelId(): Promise<string> {
  if (!token()) throw new FilesError("Хранилище файлов не подключено: нет TELEGRAM_FILES_BOT_TOKEN.");
  const fixed = process.env.TELEGRAM_FILES_CHAT_ID?.trim();
  if (fixed) return fixed;
  if (channel) return channel;
  const supabase = createAdminClient();
  const { data } = await supabase.from("app_settings").select("value").eq("key", KEY).maybeSingle();
  const saved = (data?.value as { chat_id?: string } | null)?.chat_id;
  if (saved) return (channel = saved);

  // Бота только что добавили в канал: Telegram хранит это событие сутки.
  const updates = await call("getUpdates?allowed_updates=%5B%22my_chat_member%22%2C%22channel_post%22%5D");
  const chats = ((updates.result ?? []) as any[])
    .map((u) => (u.my_chat_member?.new_chat_member?.status === "administrator" ? u.my_chat_member.chat : u.channel_post?.chat))
    .filter((c) => c && (c.type === "channel" || c.type === "supergroup"));
  const found = chats[chats.length - 1];
  if (!found) throw new FilesError("Канал для файлов не найден: добавьте бота администратором в закрытый канал и повторите.");
  channel = String(found.id);
  await supabase.from("app_settings").upsert({ key: KEY, value: { chat_id: channel, title: found.title ?? null }, updated_at: new Date().toISOString() });
  console.log(`[files] канал для файлов: ${found.title ?? channel}`);
  return channel;
}

// ---------------------------------------------------------------------
// Загрузка и выдача
// ---------------------------------------------------------------------

const safeName = (name: string) => name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, "_").trim().slice(0, 150) || "file";

/** Отправить файл в канал. caption — по нему файл легко найти в самом канале. */
export async function storeFile(buf: Buffer, name: string, mime: string, caption: string, by: string): Promise<StoredFile> {
  if (!buf.length) throw new FilesError("Файл пустой.", 400);
  if (buf.length > MAX_FILE_BYTES) throw new FilesError("Файл больше 4,5 МБ.", 413);
  const chat = await channelId();
  const fileName = safeName(name);
  for (let attempt = 1; ; attempt++) {
    const form = new FormData();
    form.set("chat_id", chat);
    form.set("caption", caption.slice(0, 1000));
    // Картинку как документ, а не как фото: Telegram не пережимает и не меняет её.
    form.set("disable_content_type_detection", "true");
    form.set("document", new Blob([new Uint8Array(buf)], { type: mime || "application/octet-stream" }), fileName);
    const r = await call("sendDocument", { method: "POST", body: form });
    if (r.ok) {
      const m = r.result;
      const doc = m.document ?? m.animation ?? m.video ?? m.audio ?? m.voice ?? m.sticker ?? m.photo?.[m.photo.length - 1];
      if (!doc?.file_id) throw new FilesError("Telegram не вернул файл.");
      return {
        id: randomBytes(8).toString("hex"),
        name: fileName,
        mime: mime || "application/octet-stream",
        size: buf.length,
        file_id: doc.file_id,
        chat_id: chat,
        message_id: m.message_id,
        by,
        at: new Date().toISOString(),
      };
    }
    // В один канал — около 20 сообщений в минуту: если Telegram просит подождать, ждём.
    if (r.retryAfter && attempt < 3 && r.retryAfter <= 25) {
      await sleep(r.retryAfter * 1000);
      continue;
    }
    console.error(`[files] не загружено: ${r.error}`);
    throw new FilesError(/chat not found|not enough rights|kicked/i.test(r.error) ? "Бот не может писать в канал для файлов: проверьте, что он администратор." : "Не удалось сохранить файл. Попробуйте ещё раз.");
  }
}

/** Скачать файл из Telegram (ответ отдаётся браузеру потоком). */
export async function fetchStoredFile(fileId: string) {
  if (!token()) throw new FilesError("Хранилище файлов не подключено.");
  const r = await call(`getFile?file_id=${encodeURIComponent(fileId)}`);
  if (!r.ok || !r.result?.file_path) throw new FilesError("Файл не найден в хранилище.", 404);
  const res = await fetch(`https://api.telegram.org/file/bot${token()}/${r.result.file_path}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok || !res.body) throw new FilesError("Не удалось получить файл.", 502);
  return res;
}

// ---------------------------------------------------------------------
// Квитанция загрузки: файл можно прикрепить только в своей компании
// ---------------------------------------------------------------------

const key = () => `dexa-files:${process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || ""}`;
const sign = (body: string) => createHmac("sha256", key()).update(body).digest("base64url");

export function fileReceipt(companyId: string, file: StoredFile) {
  const body = Buffer.from(JSON.stringify({ c: companyId, f: file })).toString("base64url");
  return `${body}.${sign(body)}`;
}

/** Проверить квитанции из браузера; чужая или подделанная — ошибка. */
export function readReceipts(companyId: string, receipts: unknown): StoredFile[] {
  if (!Array.isArray(receipts)) return [];
  return receipts.slice(0, MAX_FILES_PER_LEAD).map((r) => {
    const [body, sig] = String(r ?? "").split(".");
    const [got, want] = [Buffer.from(sig ?? ""), Buffer.from(sign(body ?? ""))];
    if (!body || got.length !== want.length || !timingSafeEqual(got, want)) throw new FilesError("Файл не найден, загрузите его ещё раз.", 400);
    const data = JSON.parse(Buffer.from(body, "base64url").toString());
    if (data.c !== companyId) throw new FilesError("Файл не найден, загрузите его ещё раз.", 400);
    return data.f as StoredFile;
  });
}

/** Файлы заявки, если они есть. */
export const leadFiles = (lead: { collected_data?: any } | null): StoredFile[] => (Array.isArray(lead?.collected_data?.files) ? lead!.collected_data.files : []);
