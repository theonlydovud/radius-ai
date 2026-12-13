import { queueAtomForSession } from "./atom";
import { screen } from "./security";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "./supabase/server";
import { getOrCreateSession } from "./conversation";
import { lockSession, replyAfterPause } from "./burst";
import { replyToPending } from "./auto-reply";
import { backendUrl, frontendUrl } from "./urls";
import { accountCompany } from "./tenant";
import { sleep } from "./background";
import type { AuthCompany } from "./auth";
import { aiSilent, notifyClientWaiting, pauseByHuman } from "./pause";
import { attachMedia, parseMedia, pendingMedia, type IncomingMedia } from "./media";

/**
 * Instagram Direct через «Instagram API with Instagram Login» (graph.instagram.com).
 * Facebook-страница не нужна: бизнес/автор-аккаунт Instagram логинится напрямую.
 *
 * Поток:
 *  1. /api/auth/instagram → окно входа Instagram → /api/auth/instagram/callback
 *  2. code → короткий токен → долгий токен (60 дней), его продлевает refreshInstagramTokens()
 *  3. /me/subscribed_apps — подписка аккаунта на вебхук `messages`
 *  4. Meta шлёт ВСЕ события приложения на ОДИН URL /api/webhooks/instagram,
 *     аккаунт находим по entry.id == accounts.platform_account_id.
 *
 * Старые аккаунты с Page Access Token (EAA…) продолжают работать через graph.facebook.com.
 */

// Без версии Graph API использует версию по умолчанию из настроек приложения в Meta.
const VERSION = process.env.INSTAGRAM_GRAPH_VERSION ? `/${process.env.INSTAGRAM_GRAPH_VERSION}` : "";
const IG_GRAPH = `https://graph.instagram.com${VERSION}`;
const FB_GRAPH = `https://graph.facebook.com${VERSION}`;
const MAX_MESSAGE_LEN = 1000; // лимит длины текста в Instagram Direct
export const SCOPES = ["instagram_business_basic", "instagram_business_manage_messages"];

/** Токены Instagram Login начинаются с IG…, Page Access Token — с EAA…. */
function isInstagramLoginToken(token: string) {
  return token.startsWith("IG");
}

/**
 * Вход Unified Login (новые приложения Meta, с 2026): токен системного пользователя, хост
 * graph.facebook.com, и аккаунт в адресе нужен явно — /me там не Instagram. Поэтому храним
 * токен вместе с id аккаунта: «fbig:<id>:<токен>».
 */
const UNIFIED_PREFIX = "fbig:";

/** Куда и с каким токеном обращаться за этот аккаунт. */
export function apiFor(stored: string): { base: string; token: string; unified: boolean } {
  if (stored.startsWith(UNIFIED_PREFIX)) {
    const [, id, ...rest] = stored.split(":");
    return { base: `${FB_GRAPH}/${id}`, token: rest.join(":"), unified: true };
  }
  return { base: `${isInstagramLoginToken(stored) ? IG_GRAPH : FB_GRAPH}/me`, token: stored, unified: false };
}

/** Ошибка Graph API с кодом Meta: по нему видно причину, текст бывает слишком общим. */
export class GraphError extends Error {
  constructor(message: string, readonly code?: number, readonly subcode?: number, readonly trace?: string) {
    super(message);
  }
  get details() {
    return [this.code && `code ${this.code}`, this.subcode && `subcode ${this.subcode}`, this.trace && `trace ${this.trace}`].filter(Boolean).join(", ");
  }
}

async function graph(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const e = data?.error ?? {};
    const msg = e.message ?? data?.error_message ?? `HTTP ${res.status}`;
    throw new GraphError(msg, e.code ?? data?.code, e.error_subcode, e.fbtrace_id);
  }
  return data;
}

// ---------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------

/**
 * Куда Instagram возвращает после входа — на наш домен (FRONTEND_URL, https://dexa.uz),
 * Vercel проксирует /api/* на backend. Раньше был адрес Render (*.onrender.com), и Chrome
 * показывал «Опасный сайт»: страница входа Instagram с возвратом на чужой поддомен похожа на фишинг.
 * Этот адрес должен быть в Meta for Developers → Instagram → Business login settings → OAuth redirect URIs.
 */
export function instagramRedirectUri() {
  return process.env.INSTAGRAM_REDIRECT_URI || frontendUrl("/api/auth/instagram/callback");
}

/**
 * Приложения Meta. INSTAGRAM_APP_ID/SECRET — текущее: через него подключаются аккаунты.
 * INSTAGRAM_OLD_APP_ID/SECRET — прежнее (доступ к нему потерян 2026-12): его вебхуки, echo наших
 * ответов и колбэки ещё принимаем, пока компании не переподключатся через новое.
 * META_APP_ID/SECRET — приложение с Unified Login (META_CONFIG_ID — его конфигурация входа).
 */
export function instagramAppIds() {
  return [process.env.INSTAGRAM_APP_ID, process.env.INSTAGRAM_OLD_APP_ID, process.env.META_APP_ID].map((v) => v?.trim()).filter(Boolean) as string[];
}
export function instagramAppSecrets() {
  return [process.env.INSTAGRAM_APP_SECRET, process.env.INSTAGRAM_OLD_APP_SECRET, process.env.META_APP_SECRET].map((v) => v?.trim()).filter(Boolean) as string[];
}

/** state подписываем секретом приложения: в нём едет выбранный агент, подделать нельзя. */
export function signState(payload: Record<string, unknown>) {
  const body = Buffer.from(JSON.stringify({ ...payload, n: randomBytes(8).toString("hex") })).toString("base64url");
  const sig = createHmac("sha256", process.env.INSTAGRAM_APP_SECRET ?? "").update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifyState(state: string | null): Record<string, any> | null {
  if (!state) return null;
  const [body, sig] = state.split(".");
  if (!body || !sig) return null;
  // Любым из секретов: вход, начатый до смены приложения, тоже завершится.
  const ok = instagramAppSecrets().some((secret) => {
    const expected = createHmac("sha256", secret).update(body).digest("base64url");
    return sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  });
  if (!ok) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
}

export function instagramAuthUrl(state: string) {
  const params = new URLSearchParams({
    client_id: process.env.INSTAGRAM_APP_ID ?? "",
    redirect_uri: instagramRedirectUri(),
    response_type: "code",
    scope: SCOPES.join(","),
    state,
    // Всегда спрашиваем логин/пароль: так в браузере, где открыт другой
    // Instagram, не привяжется случайно не тот аккаунт.
    force_reauth: "true",
  });
  return `https://www.instagram.com/oauth/authorize?${params}`;
}

export function unifiedLoginReady() {
  return Boolean(process.env.META_APP_ID?.trim() && process.env.META_APP_SECRET?.trim() && process.env.META_CONFIG_ID?.trim());
}

/**
 * Через какое приложение подключать компанию. Новое — если Instagram у неё ещё нет или подключён уже через него.
 * Прежнее — если есть аккаунты прежнего: они переезжают отдельно, обновить их доступ можно и там.
 */
export async function usesUnifiedLogin(companyId: string) {
  if (!unifiedLoginReady()) return false;
  if (process.env.META_LOGIN?.trim() === "unified") return true;
  const { data, error } = await createAdminClient().from("accounts").select("access_token").eq("company_id", companyId).eq("platform", "instagram");
  if (error) return false;
  return (data ?? []).every((a: any) => String(a.access_token ?? "").startsWith(UNIFIED_PREFIX));
}

/** Окно Unified Login: права заданы в конфигурации, а не в scope. */
export function unifiedAuthUrl(state: string) {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID?.trim() ?? "",
    config_id: process.env.META_CONFIG_ID?.trim() ?? "",
    redirect_uri: instagramRedirectUri(),
    response_type: "code",
    // Так в ссылке входа, которую даёт Meta: иначе вернётся токен, а не code.
    override_default_response_type: "true",
    prompt: "login",
    state,
  });
  return `https://www.facebook.com/dialog/oauth?${params}`;
}

/** code → токен системного пользователя вместе с id выбранного Instagram-аккаунта. */
export async function exchangeUnifiedCode(code: string) {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID?.trim() ?? "",
    client_secret: process.env.META_APP_SECRET?.trim() ?? "",
    redirect_uri: instagramRedirectUri(),
    code: code.replace(/#_=?_?$/, ""),
  });
  const { access_token: token } = await graph(`${FB_GRAPH}/oauth/access_token`, { method: "POST", body: params });
  if (!token) throw new Error("Meta не вернула access_token.");
  const r = await graph(`${FB_GRAPH}/me/assigned_instagram_accounts?fields=id,username&access_token=${encodeURIComponent(token)}`);
  const list = (r.data ?? []) as { id: string; username?: string }[];
  if (!list.length) throw new Error("Meta не дала доступ ни к одному Instagram. В окне входа выберите профессиональный аккаунт (Бизнес или Автор) и подключите снова.");
  if (list.length > 1) throw new Error(`Выбрано несколько аккаунтов: ${list.map((a) => `@${a.username ?? a.id}`).join(", ")}. Подключите снова и оставьте в окне входа один.`);
  return `${UNIFIED_PREFIX}${list[0].id}:${token}`;
}

/** code → долгоживущий (60 дней) токен. */
export async function exchangeCodeForToken(rawCode: string) {
  // Instagram дописывает к code "#_" — это не часть кода.
  const code = rawCode.replace(/#_$/, "");
  const form = new URLSearchParams({
    client_id: process.env.INSTAGRAM_APP_ID ?? "",
    client_secret: process.env.INSTAGRAM_APP_SECRET ?? "",
    grant_type: "authorization_code",
    redirect_uri: instagramRedirectUri(),
    code,
  });
  const short = await graph("https://api.instagram.com/oauth/access_token", { method: "POST", body: form });
  // Ответ бывает и плоским, и обёрнутым в data[] — поддерживаем оба формата.
  const shortToken: string | undefined = short.access_token ?? short.data?.[0]?.access_token;
  if (!shortToken) throw new Error("Instagram не вернул access_token.");

  return exchangeForLongToken(shortToken);
}

/**
 * Короткий токен (1 час) → долгий (60 дней). Если Meta отказала («Unsupported request»),
 * пробуем версионный адрес, а затем выясняем причину по самому аккаунту, чтобы показать
 * понятную ошибку, а не английский текст Meta.
 */
async function exchangeForLongToken(shortToken: string) {
  const query = `grant_type=ig_exchange_token&client_secret=${encodeURIComponent(
    process.env.INSTAGRAM_APP_SECRET ?? ""
  )}&access_token=${encodeURIComponent(shortToken)}`;
  let firstError: GraphError | undefined;
  for (const base of ["https://graph.instagram.com", `https://graph.instagram.com/${process.env.INSTAGRAM_GRAPH_VERSION || "v23.0"}`]) {
    try {
      const long = await graph(`${base}/access_token?${query}`);
      if (long.access_token) return long.access_token as string;
    } catch (e: any) {
      firstError ??= e;
      console.warn(`[ig] обмен на долгий токен через ${base} не удался: ${e?.message} (${e?.details ?? ""})`);
    }
  }

  // Какой аккаунт вошёл и доступен ли он вообще с этим токеном.
  let who = "";
  try {
    const me = await graph(`https://graph.instagram.com/me?fields=user_id,username&access_token=${encodeURIComponent(shortToken)}`);
    // Тип аккаунта — отдельным запросом: если Meta не отдаст поле, имя аккаунта всё равно известно.
    const type: string | undefined = await graph(
      `https://graph.instagram.com/me?fields=account_type&access_token=${encodeURIComponent(shortToken)}`
    ).then((r) => r.account_type, () => undefined);
    who = `@${me.username}${type ? ` (${type})` : ""}`;
    console.warn(`[ig] вошёл ${who}, но долгий токен Meta не выдала`);
    if (type && !["BUSINESS", "MEDIA_CREATOR", "CREATOR"].includes(type.toUpperCase())) {
      throw new Error(`@${me.username} — личный аккаунт. Переключите его на профессиональный (Бизнес или Автор) в настройках Instagram и подключите снова.`);
    }
  } catch (e: any) {
    if (!(e instanceof GraphError)) throw e;
    console.warn(`[ig] короткий токен не открывает аккаунт: ${e.message} (${e.details})`);
  }
  throw new Error(
    `Instagram не выдал долгий доступ${who ? ` для ${who}` : ""}. Проверьте: аккаунт профессиональный (Бизнес или Автор), ` +
      `вы вошли тем, кто ведёт его сообщения, и этот Instagram добавлен в роли приложения в Meta for Developers. ` +
      `Ответ Meta: ${firstError?.message ?? "нет"}${firstError?.details ? ` (${firstError.details})` : ""}.`
  );
}

// ---------------------------------------------------------------------
// Аккаунт
// ---------------------------------------------------------------------

export type InstagramProfile = { platform_account_id: string; username: string };

/**
 * Проверяет токен и возвращает ID аккаунта, который приходит в вебхуках (entry.id).
 * Для Instagram Login это поле user_id (не id — тот app-scoped).
 */
export async function getInstagramProfile(token: string): Promise<InstagramProfile> {
  const api = apiFor(token);
  if (api.unified) {
    const me = await graph(`${api.base}?fields=id,username&access_token=${encodeURIComponent(api.token)}`);
    return { platform_account_id: String(me.id), username: me.username ?? "" };
  }
  if (isInstagramLoginToken(token)) {
    const me = await graph(`${IG_GRAPH}/me?fields=user_id,username&access_token=${encodeURIComponent(token)}`);
    return { platform_account_id: String(me.user_id ?? me.id), username: me.username ?? "" };
  }
  // Page Access Token: берём привязанный к странице Instagram Business аккаунт.
  const page = await graph(
    `${FB_GRAPH}/me?fields=name,instagram_business_account{id,username}&access_token=${encodeURIComponent(token)}`
  );
  const ig = page.instagram_business_account;
  if (!ig) throw new Error(`К странице «${page.name}» не привязан Instagram Business аккаунт.`);
  return { platform_account_id: String(ig.id), username: ig.username ?? page.name ?? "" };
}

/** Подписывает аккаунт на вебхук messages (без этого Meta не шлёт события). */
export async function subscribeInstagramWebhooks(token: string) {
  const api = apiFor(token);
  await graph(
    `${api.base}/subscribed_apps?subscribed_fields=messages&access_token=${encodeURIComponent(api.token)}`,
    { method: "POST" }
  );
}

/** На какие поля вебхука аккаунт подписан на стороне Meta (для диагностики). */
export async function getInstagramSubscriptions(token: string): Promise<string[]> {
  const api = apiFor(token);
  const r = await graph(`${api.base}/subscribed_apps?access_token=${encodeURIComponent(api.token)}`);
  const rows: any[] = r.data ?? [];
  return [...new Set(rows.flatMap((row) => row.subscribed_fields ?? []))].map(String);
}

/** Полная проверка/подготовка аккаунта: профиль + подписка на вебхуки. */
export async function connectInstagramAccount(token: string) {
  const profile = await getInstagramProfile(token);
  await subscribeInstagramWebhooks(token);
  return profile;
}

/**
 * Долгий токен живёт 60 дней. Продлеваем все токены Instagram Login раз в сутки
 * (Meta разрешает продление токена, которому больше 24 часов — остальные ошибки игнорируем).
 */
export async function refreshInstagramTokens() {
  const supabase = createAdminClient();
  const { data } = await supabase.from("accounts").select("id, access_token").eq("platform", "instagram");
  for (const acc of (data ?? []) as { id: string; access_token: string }[]) {
    if (!acc.access_token || !isInstagramLoginToken(acc.access_token)) continue;
    try {
      const r = await graph(
        `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(
          acc.access_token
        )}`
      );
      if (r.access_token) await supabase.from("accounts").update({ access_token: r.access_token }).eq("id", acc.id);
    } catch (e: any) {
      console.warn(`[ig:${acc.id.slice(0, 8)}] token refresh skipped: ${e?.message}`);
    }
  }
}

// ---------------------------------------------------------------------
// Отправка
// ---------------------------------------------------------------------

function splitMessage(text: string) {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > MAX_MESSAGE_LEN) {
    let cut = rest.lastIndexOf("\n", MAX_MESSAGE_LEN);
    if (cut < MAX_MESSAGE_LEN / 2) cut = rest.lastIndexOf(" ", MAX_MESSAGE_LEN);
    if (cut < MAX_MESSAGE_LEN / 2) cut = MAX_MESSAGE_LEN;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Отправить текст клиенту (длинный — частями). Каждая часть сначала записывается в sent_messages:
 * по этому списку её echo отличается от сообщения, которое человек написал в Instagram.
 * canSend спрашиваем перед каждой частью: «нет» — остальное не отправляем.
 * Возвращает то, что ушло ("" — ничего).
 */
export async function sendInstagramMessage(
  token: string,
  recipientId: string,
  text: string,
  opts: { sessionId: string; canSend?: () => Promise<boolean> }
) {
  const supabase = createAdminClient();
  const api = apiFor(token);
  const sent: string[] = [];
  for (const part of splitMessage(text)) {
    const record = () => supabase.from("sent_messages").insert({ session_id: opts.sessionId, text: part }).select("id").single();
    let { data: out, error } = await record();
    // Без этой записи своё echo не отличить от сообщения человека — пробуем ещё раз.
    if (error) ({ data: out, error } = await record());
    if (error) console.error(`[ig] исходящее не записано: ${error.message}`);
    if (opts.canSend && !(await opts.canSend())) {
      // Не отправили — echo не будет. Иначе такой же текст от человека мы приняли бы за свой.
      if (out) await supabase.from("sent_messages").delete().eq("id", out.id);
      break;
    }
    const res = await graph(`${api.base}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${api.token}` },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: part } }),
    });
    sent.push(part);
    // Echo мог прийти раньше и уже записать свой id — его не затираем.
    if (out && res.message_id) await supabase.from("sent_messages").update({ mid: String(res.message_id) }).eq("id", out.id).is("mid", null);
  }
  return sent.join("\n");
}

// ---------------------------------------------------------------------
// Вебхук
// ---------------------------------------------------------------------

/**
 * Проверка подписи X-Hub-Signature-256. Meta подписывает тело секретом приложения;
 * принимаем любой из настроенных секретов. Если ни один не задан — не проверяем.
 */
export function verifyWebhookSignature(rawBody: string, header: string | null) {
  const secrets = [...instagramAppSecrets(), process.env.FACEBOOK_APP_SECRET].filter(Boolean) as string[];
  if (secrets.length === 0) return true;
  if (!header?.startsWith("sha256=")) return false;
  const got = Buffer.from(header.slice(7));
  return secrets.some((s) => {
    const expected = Buffer.from(createHmac("sha256", s).update(rawBody).digest("hex"));
    return expected.length === got.length && timingSafeEqual(expected, got);
  });
}

type IgAccount = { id: string; account_name: string; access_token: string; company_id?: string | null };
type IgEvent = {
  sender?: { id?: string };
  recipient?: { id?: string };
  /** Когда сообщение отправлено (мс). */
  timestamp?: number;
  message?: { mid?: string; text?: string; is_echo?: boolean; app_id?: string | number; attachments?: unknown[]; is_deleted?: boolean };
  [key: string]: unknown;
};

/** Что за событие пришло, если в нём нет текста — для логов. */
function describeEvent(event: IgEvent, field?: string) {
  if (event.read) return "прочтение (messaging_seen)";
  if (event.reaction) return "реакция на сообщение";
  if (event.postback) return "нажатие кнопки (postback)";
  if (event.referral) return "переход по ссылке (referral)";
  if (event.message_edit) return "редактирование сообщения";
  if (event.message?.is_deleted) return "удаление сообщения";
  if (event.message?.attachments) return "вложение (фото/видео/стикер/голосовое)";
  return `неизвестное событие${field ? ` (поле ${field})` : ""}: ${JSON.stringify(event).slice(0, 400)}`;
}

const g = globalThis as unknown as {
  __radiusIg?: { seen: Set<string>; names: Map<string, string> };
};
const reg = (g.__radiusIg ??= { seen: new Set(), names: new Map() });

/** Meta иногда присылает событие дважды: первый отсев — память, второй — messages.external_id. */
function firstTime(mid: string) {
  if (reg.seen.has(mid)) return false;
  reg.seen.add(mid);
  if (reg.seen.size > 2000) reg.seen.delete(reg.seen.values().next().value as string);
  return true;
}

/**
 * Разбирает тело вебхука. Промис завершается, когда все сообщения сохранены и бот на них
 * ответил (после паузы склейки) — маршрут отдаёт 200 сразу, а этот промис держит в фоне.
 */
export async function handleInstagramWebhook(body: any, fixedAccountId?: string) {
  if (body?.object && body.object !== "instagram" && body.object !== "page") return;
  const supabase = createAdminClient();
  const tasks: Promise<void>[] = [];

  for (const entry of body?.entry ?? []) {
    // Реальные события приходят в messaging[], тестовые из кабинета Meta — в changes[].
    const changes: any[] = entry.changes ?? [];
    for (const c of changes.filter((c) => c.field !== "messages")) {
      console.log(`[ig] событие поля «${c.field}» — не сообщение, пропускаю`);
    }
    const events: IgEvent[] = entry.messaging ?? changes.filter((c) => c.field === "messages").map((c) => c.value);

    for (const event of events) {
      const senderId = event.sender?.id;
      const message = event.message;
      if (!senderId || !message || message.is_deleted) {
        console.log(`[ig] пропущено (не сообщение): ${describeEvent(event)}`);
        continue;
      }

      let q = supabase.from("accounts").select("id, account_name, access_token, company_id").eq("platform", "instagram");
      q = fixedAccountId
        ? q.eq("id", fixedAccountId)
        : q.in("platform_account_id", [String(entry.id), event.recipient?.id].filter(Boolean));
      const { data: accounts } = await q.limit(1);
      const account: IgAccount | undefined = accounts?.[0];
      if (!account?.access_token) {
        console.warn(`[ig] нет аккаунта для entry.id=${entry.id} — подключите его во вкладке «Аккаунты»`);
        continue;
      }
      const company = await accountCompany(account.id);
      const flags = company?.settings.flags;

      const text = message.text ?? "";
      const media = flags?.media ? parseMedia(message) : [];

      if (message.is_echo) {
        // Echo приходит на каждое исходящее сообщение. Наше приложение — точно не человек; чужой app_id
        // (например, Meta Business Suite) ничего не доказывает, поэтому дальше сверяем id сообщения.
        const ours = message.app_id !== undefined && instagramAppIds().includes(String(message.app_id));
        const clientId = event.recipient?.id;
        if (!company || !flags?.human_pause || ours || !clientId || !message.mid || !firstTime(message.mid)) continue;
        // Ни текста, ни вложения — это не ответ клиенту, ИИ не останавливаем.
        if (!text && !message.attachments?.length) {
          console.log(`[ig] echo без содержания — паузы нет: ${describeEvent(event)}`);
          continue;
        }
        tasks.push(receiveHumanEcho(account, company, clientId, text, media, message, event.timestamp).catch((e) => console.error(`[ig] echo: ${e?.message ?? e}`)));
        continue;
      }
      if (senderId === String(entry.id)) continue;
      if (!text && !media.length) {
        console.log(`[ig] пропущено (нет текста и вложений): ${describeEvent(event)}`);
        continue;
      }
      const mid = message.mid ?? `${senderId}:${text || "attachment"}`;
      if (!firstTime(mid)) continue;
      tasks.push(receiveInstagramMessage(account, company, senderId, text, media, mid).catch((e) => console.error(`[ig] ${e?.message ?? e}`)));
    }
  }
  await Promise.all(tasks);
}

async function clientName(token: string, senderId: string) {
  const cached = reg.names.get(senderId);
  if (cached) return cached;
  let name = "Клиент Instagram";
  try {
    const api = apiFor(token);
    if (api.unified || isInstagramLoginToken(token)) {
      const u = await graph(`${api.unified ? FB_GRAPH : IG_GRAPH}/${senderId}?fields=username,name&access_token=${encodeURIComponent(api.token)}`);
      name = u.name || (u.username ? `@${u.username}` : name);
    }
  } catch {
    /* профиль может быть недоступен — не критично */
  }
  reg.names.set(senderId, name);
  return name;
}

/** Instagram может чуть изменить текст: пробелы, невидимые символы, вид эмодзи и букв. */
const normText = (t: string) =>
  t
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFE0E\uFE0F\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
const OWN_ECHO_MS = 10 * 60_000;

/**
 * Это echo нашего сообщения (бот или CRM)? Сначала по id. Если echo обогнало ответ Meta или id не
 * совпал — по тексту: каждая наша отправка «забирает» ровно одно echo, поэтому такой же текст,
 * который человек напишет позже, своим уже не считается. Если наше сообщение уходит прямо сейчас и
 * его id ещё не записан, немного ждём id. Ошибка базы — исключение, а не «человек».
 */
async function isOwnEcho(sessionId: string, mid: string, text: string) {
  const supabase = createAdminClient();
  const echoed_at = new Date().toISOString();
  for (let attempt = 0; ; attempt++) {
    const byId = await supabase.from("sent_messages").update({ echoed_at }).eq("mid", mid).select("id");
    if (byId.error) throw new Error(byId.error.message);
    if (byId.data?.length) return true;

    const { data, error } = await supabase
      .from("sent_messages")
      .select("id, text, mid, created_at")
      .eq("session_id", sessionId)
      .is("echoed_at", null)
      .gte("created_at", new Date(Date.now() - OWN_ECHO_MS).toISOString())
      .order("created_at", { ascending: true });
    if (error) throw new Error(error.message);
    const waiting = (data ?? []) as { id: string; text: string; mid: string | null; created_at: string }[];
    for (const row of text ? waiting : []) {
      if (normText(row.text) !== normText(text)) continue;
      const { data: claimed } = await supabase.from("sent_messages").update({ echoed_at, mid }).eq("id", row.id).is("echoed_at", null).select("id");
      if (claimed?.length) return true;
    }
    const sending = waiting.some((row) => !row.mid && Date.now() - Date.parse(row.created_at) < 30_000);
    if (!sending || attempt >= 10) return false;
    await sleep(300);
  }
}

/** Человек не успеет прочитать сообщение клиента и ответить быстрее. Автоответ Instagram приходит за 1–2 секунды. */
const AUTO_REPLY_MS = 4000;
/** Насколько запись о сообщении клиента может отстать от автоответа на него. */
const DELIVERY_LAG_MS = 1500;
/** Echo пришло с опозданием — по времени уже не понять, автоответ это или человек. */
const FRESH_MS = 10_000;
/** Человек недавно писал в этот чат — значит, он его и ведёт. */
const HUMAN_ACTIVE_MS = 60 * 60_000;

/**
 * Автоответ Instagram (приветствие, «мгновенный ответ»)? Особой пометки у него нет, отличаем по скорости:
 * ушёл почти сразу после сообщения клиента в чате, где человек сам не пишет. ИИ из-за него не замолкает.
 */
async function isAutoReply(session: any, sentAt: number | null) {
  if (!sentAt || Date.now() - sentAt > FRESH_MS) return false;
  if (aiSilent(session) || (session.last_human_at && Date.now() - Date.parse(session.last_human_at) < HUMAN_ACTIVE_MS)) return false;
  const supabase = createAdminClient();
  const latest = () => supabase.from("messages").select("sender, created_at").eq("session_id", session.id).order("created_at", { ascending: false }).limit(1);
  const rightAfterClient = async () => {
    const { data } = await latest().eq("sender", "user");
    if (!data?.length) return false;
    const gap = sentAt - Date.parse(data[0].created_at);
    return gap > -DELIVERY_LAG_MS && gap < AUTO_REPLY_MS;
  };
  if (await rightAfterClient()) return true;
  // Клиент ждёт ответа, и ИИ, возможно, уже его готовит: это человек, паузу включаем сразу.
  if ((await latest()).data?.[0]?.sender === "user") return false;
  // Echo автоответа могло обогнать само сообщение клиента. Ждать безопасно: отвечать ИИ сейчас не на что.
  await sleep(2000);
  return rightAfterClient();
}

/**
 * Клиенту написали с нашего аккаунта. Если это человек (приложение Instagram, Meta Business Suite),
 * бот в этом чате сразу замолкает, ответ, который он готовил, не уйдёт, а сообщение попадает в историю.
 * Свои сообщения (бот, CRM) и автоответы Instagram паузу не включают. В «Знания» отсюда ничего не
 * пишется: предложения собирает lib/learning.ts, а добавляет их только руководитель.
 */
async function receiveHumanEcho(
  account: IgAccount,
  company: AuthCompany,
  clientId: string,
  text: string,
  media: IncomingMedia[],
  message: NonNullable<IgEvent["message"]>,
  timestamp?: number
) {
  const supabase = createAdminClient();
  const tag = `[ig:${account.id.slice(0, 8)}]`;
  const mid = message.mid!;
  // Время из Meta — в миллисекундах; на случай секунд переводим.
  const sentAt = typeof timestamp === "number" && timestamp > 0 ? (timestamp < 1e12 ? timestamp * 1000 : timestamp) : null;
  const session = await getOrCreateSession(supabase, account.id, clientId, () => clientName(account.access_token, clientId));
  if (!session) throw new Error("диалог не найден и не создан");

  // Повтор доставки: это сообщение уже учтено, отсчёт паузы заново не начинаем.
  const { data: dup } = await supabase.from("messages").select("id").eq("session_id", session.id).eq("external_id", mid).limit(1);
  if (dup?.length) return;
  if (await isOwnEcho(session.id, mid, text)) return console.log(`${tag} echo своего сообщения — паузы нет`);
  if (await isAutoReply(session, sentAt)) {
    // Запоминаем id, чтобы повтор доставки не приняли за человека. В историю не пишем: автоответ — не ответ
    // на вопрос, иначе ИИ решил бы, что клиенту уже ответили.
    await supabase.from("sent_messages").insert({ session_id: session.id, text, mid, echoed_at: new Date().toISOString() });
    return console.log(`${tag} автоответ Instagram (сразу после сообщения клиента) — паузы нет`);
  }

  // Echo старого сообщения: отсчёт от него уже прошёл. Сохраняем в историю на своё место, паузу не включаем.
  const late = sentAt !== null && Date.now() - sentAt > company.settings.pause.minutes * 60_000;
  if (!late) await pauseByHuman(session, company, "instagram");
  // app_id и опоздание в логе: по ним видно, что присылает Meta из приложения Instagram и из Business Suite.
  const lag = sentAt ? `${Math.round((Date.now() - sentAt) / 1000)} с` : "неизвестно";
  console.log(
    `${tag} клиенту ${clientId} написал человек из Instagram — ${late ? "сообщение старое, паузы нет" : "ИИ на паузе"} ` +
      `(app_id: ${message.app_id ?? "нет"}, текст: ${text.length} симв., вложений: ${message.attachments?.length ?? 0}, задержка echo: ${lag})`
  );

  const { data: inserted, error } = await supabase
    .from("messages")
    .insert({ session_id: session.id, sender: "manager", source: "instagram", text: text || (media.length ? "" : "[вложение]"), external_id: mid, ...(media.length ? { media: pendingMedia(media) } : {}), ...(late ? { created_at: new Date(sentAt!).toISOString() } : {}) })
    .select("id")
    .single();
  if (error) {
    if (error.code !== "23505") console.error(`[ig] сообщение человека не сохранено: ${error.message}`);
    return;
  }
  queueAtomForSession(session.id);
  if (media.length) await attachMedia({ messageId: inserted.id, sessionId: session.id, accountId: account.id, companyId: company.id, text, incoming: media });
}

/**
 * Сообщение клиента: сразу в БД, ответ — после паузы (см. burst.ts).
 * Meta иногда присылает одно сообщение дважды: повтор узнаём по mid.
 * Вложения скачиваются параллельно с паузой: если не успеют, ответ их подождёт (auto-reply.ts).
 */
async function receiveInstagramMessage(account: IgAccount, company: AuthCompany | null, senderId: string, text: string, media: IncomingMedia[], mid: string) {
  const supabase = createAdminClient();
  const tag = `[ig:${account.id.slice(0, 8)}]`;
  const session = await getOrCreateSession(supabase, account.id, senderId, () => clientName(account.access_token, senderId));
  if (!session) return;

  const { data: dup, error: dupError } = await supabase.from("messages").select("id").eq("session_id", session.id).eq("external_id", mid).limit(1);
  if (!dupError && dup?.length) return;
  const row = { session_id: session.id, sender: "user", text, ...(media.length ? { media: pendingMedia(media) } : {}) };
  let { data: inserted, error } = await supabase.from("messages").insert({ ...row, external_id: mid }).select("id").single();
  if (error && /external_id/.test(error.message)) {
    ({ data: inserted, error } = await supabase.from("messages").insert(row).select("id").single());
  }
  if (error || !inserted) {
    if (error?.code !== "23505") console.error(`${tag} сообщение не сохранено: ${error?.message}`);
    return;
  }
  console.log(`${tag} сообщение от ${senderId}: «${text.slice(0, 60)}»${media.length ? ` + вложения: ${media.map((m) => m.kind).join(", ")}` : ""}`);
  queueAtomForSession(session.id);
  const messageId: string = inserted.id;
  const check = (t: string) => screen(t, { companyId: account.company_id, source: "client", accountId: account.id, sessionId: session.id });
  const full = media.length
    ? attachMedia({ messageId, sessionId: session.id, accountId: account.id, companyId: account.company_id ?? null, text, incoming: media })
    : Promise.resolve(text);

  // Отсчёт паузы сообщение клиента не меняет. Когда пауза закончится, на него ответит lib/pause-end.ts.
  if (aiSilent(session)) {
    console.log(`${tag} диалог у человека — ИИ не отвечает`);
    const said = await full;
    await check(said);
    if (company && session.status !== "manager_takeover") await notifyClientWaiting(session.id, company, said);
    return;
  }

  await Promise.all([full.then(check), replyAfterPause(session.id, messageId, () => replyNow(account, senderId))]);
}

/** Ответить сейчас на всё, что клиент написал после последнего ответа. Блокировку диалога берёт вызывающий. */
export function replyNow(account: Pick<IgAccount, "id" | "access_token">, senderId: string) {
  return replyToPending({
    accountId: account.id,
    clientId: senderId,
    clientName: "Клиент Instagram",
    tag: `[ig:${account.id.slice(0, 8)}]`,
    send: (text, sessionId, canSend) => sendInstagramMessage(account.access_token, senderId, text, { sessionId, canSend }),
  });
}

export async function retryInstagramReply(account: Pick<IgAccount, "id" | "access_token">, senderId: string, sessionId: string, gapMs: number) {
  if (!(await lockSession(sessionId, gapMs))) return;
  await replyNow(account, senderId);
}

/** Раз в сутки: список исходящих старше недели уже не нужен, их echo давно пришло. */
export async function cleanupSentMessages() {
  const { error } = await createAdminClient().from("sent_messages").delete().lt("created_at", new Date(Date.now() - 7 * 86_400_000).toISOString());
  if (error) throw new Error(error.message);
}
