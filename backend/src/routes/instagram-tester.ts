import { createAdminClient } from "../lib/supabase/server";
import { unifiedLoginReady, usesUnifiedLogin } from "../lib/instagram";
import { platformAdminIds } from "../lib/platform";
import { sendToEmployee } from "../lib/dexa-bot";
import type { RouteContext } from "../index";

/**
 * Заявка в Instagram-тестеры нового приложения Meta. Пока приложение не опубликовано (нет App Review),
 * подключиться может только аккаунт из App roles → Instagram Testers, а API для этого у Meta нет.
 * Клиент указывает свой @username → владельцу DexaAI в Telegram приходит заявка со ссылкой на роли
 * приложения → он добавляет аккаунт → клиент принимает приглашение в Instagram и подключается.
 * Заявка хранится в companies.settings.ig_tester. После публикации: META_APP_LIVE=1 — шаг пропадает.
 */

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** @name, name, ссылка instagram.com/name → name; null, если это не имя Instagram. */
export function cleanUsername(raw: unknown) {
  let s = String(raw ?? "").trim();
  const m = s.match(/instagram\.com\/([^/?#\s]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@+/, "").toLowerCase();
  return /^[a-z0-9._]{1,30}$/.test(s) ? s : null;
}

async function needed(companyId: string) {
  if (process.env.META_APP_LIVE?.trim() === "1" || !unifiedLoginReady()) return false;
  return usesUnifiedLogin(companyId);
}

async function company(id: string) {
  const { data } = await createAdminClient().from("companies").select("id, name, settings").eq("id", id).maybeSingle();
  return data;
}

function view(c: any, need: boolean) {
  const r = c?.settings?.ig_tester;
  return { needed: need, username: r?.username ?? null, requested_at: r?.requested_at ?? null };
}

export async function GET(_req: Request, ctx: RouteContext) {
  const id = ctx.auth!.company.id;
  return Response.json({ data: view(await company(id), await needed(id)) });
}

/** Повторная заявка на тот же аккаунт раньше — без нового сообщения владельцу. */
const RENOTIFY_MS = 10 * 60_000;

export async function POST(req: Request, ctx: RouteContext) {
  const body = await req.json().catch(() => ({}));
  const username = cleanUsername(body?.username);
  if (!username) return Response.json({ error: "Укажите имя Instagram-аккаунта, например @dexaai.uz." }, { status: 400 });
  const c = await company(ctx.auth!.company.id);
  if (!c) return Response.json({ error: "Компания не найдена." }, { status: 404 });

  const prev = c.settings?.ig_tester;
  const repeat = prev?.username === username && Date.now() - Date.parse(prev.requested_at) < RENOTIFY_MS;
  if (!repeat) {
    const settings = { ...(c.settings ?? {}), ig_tester: { username, requested_at: new Date().toISOString() } };
    const { error } = await createAdminClient().from("companies").update({ settings }).eq("id", c.id);
    if (error) return Response.json({ error: "Не удалось сохранить заявку." }, { status: 500 });
    c.settings = settings;

    const appId = process.env.META_APP_ID?.trim() ?? "";
    const html = [
      "🧪 <b>Заявка в Instagram-тестеры</b>",
      `Компания: <b>${esc(c.name)}</b>`,
      `Instagram: <a href="https://www.instagram.com/${esc(username)}/">@${esc(username)}</a>`,
      "",
      "App roles → Roles → Instagram Testers → Add Instagram Testers → вставьте имя → Submit.",
    ].join("\n");
    const button = { text: "Открыть роли приложения", url: `https://developers.facebook.com/apps/${appId}/roles/roles/` };
    let sent = 0;
    for (const id of await platformAdminIds()) if (await sendToEmployee(id, html, button)) sent++;
    if (!sent) console.warn(`[ig-tester] заявка @${username} (${c.name}) не дошла ни до одного владельца`);
  }
  return Response.json({ data: view(c, await needed(c.id)) });
}
