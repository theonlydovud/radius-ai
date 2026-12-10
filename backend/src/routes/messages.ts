import { queueAtomForSession } from "../lib/atom";
import { createAdminClient } from "../lib/supabase/server";
import type { RouteContext } from "../index";
import { ownsSession } from "../lib/tenant";
import { sendInstagramMessage } from "../lib/instagram";
import { pauseByHuman, resumed, undoPause } from "../lib/pause";
import { withMediaUrls } from "../lib/media";
import type { AuthUser } from "../lib/auth";

/** Менеджеру доступны диалоги его заявок и общие диалоги с партнёрами; руководителю и супер-админу — все. */
async function canOpen(auth: AuthUser, sessionId: string) {
  if (auth.role !== "manager") return true;
  const { data } = await createAdminClient()
    .from("leads")
    .select("id")
    .eq("session_id", sessionId)
    .eq("company_id", auth.company.id)
    .or(`manager_id.eq.${auth.manager_id ?? "00000000-0000-0000-0000-000000000000"},kind.eq.partner`)
    .limit(1);
  return Boolean(data?.length);
}

/**
 * Переписка диалога и кто его ведёт. Менеджер видит только диалоги своих заявок.
 * ?known=<session.updated_at> — ничего не изменилось: { unchanged: true } без сообщений (страница
 * спрашивает каждые несколько секунд). now — время сервера: по нему идёт обратный отсчёт паузы.
 */
export async function GET(req: Request, ctx?: RouteContext) {
  const supabase = createAdminClient();
  const { searchParams } = new URL(req.url);
  const sessionId = searchParams.get("session_id");

  if (!sessionId) {
    return Response.json({ error: "session_id обязателен." }, { status: 400 });
  }

  const auth = ctx?.auth;
  if (!(await ownsSession(auth!.company.id, sessionId))) return Response.json({ error: "Диалог не найден." }, { status: 404 });
  if (!(await canOpen(auth!, sessionId))) return Response.json({ error: "Это не ваш диалог." }, { status: 403 });

  // Сначала диалог, потом сообщения, не одновременно: иначе новое сообщение могло бы не попасть в ответ,
  // а updated_at уже учёл бы его, и страница считала бы, что всё загружено.
  // «*» — до миграции колонок паузы нет.
  const { data: s } = await supabase.from("chat_sessions").select("*").eq("id", sessionId).maybeSingle();
  const session = s && {
    id: s.id,
    status: s.status,
    paused_by: s.paused_by ?? null,
    paused_name: s.paused_name ?? null,
    pause_until: s.pause_until ?? null,
    updated_at: s.updated_at ?? null,
  };
  const now = new Date().toISOString();
  if (session?.updated_at && session.updated_at === searchParams.get("known")) return Response.json({ unchanged: true, session, now });

  const { data, error } = await supabase.from("messages").select("*").eq("session_id", sessionId).order("created_at", { ascending: true });
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data: await withMediaUrls(data ?? []), session, now });
}

/** POST /api/messages/resume { session_id } — «Вернуть ИИ» после «Перехватить диалог» (мягкая пауза снимается сама). */
export const resume = {
  async POST(req: Request, ctx: RouteContext) {
    const body = await req.json().catch(() => ({}));
    const id = String(body.session_id ?? "");
    if (!(await ownsSession(ctx.auth!.company.id, id))) return Response.json({ error: "Диалог не найден." }, { status: 404 });
    if (!(await canOpen(ctx.auth!, id))) return Response.json({ error: "Это не ваш диалог." }, { status: 403 });
    const update = (patch: object) => createAdminClient().from("chat_sessions").update(patch).eq("id", id).eq("status", "manager_takeover");
    let { error } = await update(resumed());
    if (error && /pause|resume/.test(error.message)) ({ error } = await update({ status: "ai_active" })); // до миграции
    if (error) return Response.json({ error: error.message }, { status: 500 });
    return Response.json({ ok: true });
  },
};

export async function POST(req: Request, ctx?: RouteContext) {
  const supabase = createAdminClient();
  const body = await req.json();
  if (!(await ownsSession(ctx!.auth!.company.id, body.session_id))) return Response.json({ error: "Диалог не найден." }, { status: 404 });

  if (!body.session_id || !body.text || !body.sender) {
    return Response.json(
      { error: "Поля session_id, sender и text обязательны." },
      { status: 400 }
    );
  }

  // Менеджер пишет только в диалоги своих заявок (и в общие диалоги с партнёрами) и только как «manager».
  if (ctx!.auth!.role === "manager") {
    if (body.sender !== "manager") return Response.json({ error: "Менеджер отправляет только свои ответы." }, { status: 403 });
    if (!(await canOpen(ctx!.auth!, body.session_id))) return Response.json({ error: "Это не ваш диалог." }, { status: 403 });
  }

  if (body.sender === "manager") {
    const { data: session } = await supabase.from("chat_sessions").select("*").eq("id", body.session_id).single();
    if (!session) return Response.json({ error: "Диалог не найден." }, { status: 404 });
    const { data: account } = await supabase.from("accounts").select("access_token").eq("id", session.account_id).maybeSingle();
    if (!account?.access_token) return Response.json({ error: "Instagram-аккаунт не подключён." }, { status: 400 });
    const { company, name } = ctx!.auth!;
    const auto = company.settings.flags.human_pause;
    // Сначала пауза, потом отправка: ответ, который бот готовит прямо сейчас, не должен уйти следом.
    let pausedAt = "";
    if (auto) pausedAt = await pauseByHuman(session, company, "crm", name);
    else await supabase.from("chat_sessions").update({ status: "manager_takeover" }).eq("id", session.id);
    try {
      await sendInstagramMessage(account.access_token, session.client_id, String(body.text), { sessionId: session.id });
    } catch (e: any) {
      // Клиент ничего не получил — возвращаем диалог в прежнее состояние.
      if (auto) await undoPause(session, pausedAt);
      else await supabase.from("chat_sessions").update({ status: session.status }).eq("id", session.id);
      return Response.json({ error: e?.message ?? "Не удалось отправить сообщение в Instagram." }, { status: 502 });
    }

    const { error: saveError } = await supabase
      .from("messages")
      .insert({ session_id: session.id, sender: "manager", text: body.text, ...(auto ? { source: "crm", author: name } : {}) });
    if (saveError) console.error(`[messages] ответ менеджера отправлен, но не сохранён: ${saveError.message}`);
    else queueAtomForSession(session.id);
    return Response.json({ success: true });
  }

  const { data, error } = await supabase
    .from("messages")
    .insert({
      session_id: body.session_id,
      sender: body.sender,
      text: body.text,
    })
    .select()
    .single();

  if (error) return Response.json({ error: error.message }, { status: 500 });
  queueAtomForSession(body.session_id);
  return Response.json({ data });
}
