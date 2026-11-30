import { createAdminClient } from "./supabase/server";
import type { AuthCompany } from "./auth";
import { sendToEmployee } from "./dexa-bot";
import { escapeHtml, getLeadNotifySettings, resolveTarget, tgCall } from "./lead-notify";
import { frontendUrl } from "./urls";

/**
 * Когда ИИ молчит в чате:
 *   мягкая пауза (флаг human_pause) — её включает ТОЛЬКО сообщение человека клиенту (из CRM или
 *     Instagram, см. receiveHumanEcho в instagram.ts). Сообщения клиента её не включают и не продлевают. Статус остаётся
 *     ai_active, ИИ молчит до pause_until: N минут после ПОСЛЕДНЕГО сообщения человека
 *     (settings.pause.minutes). Что ИИ делает потом — lib/pause-end.ts;
 *   «Перехватить диалог» — status = manager_takeover: ИИ молчит, пока не нажмут «Вернуть ИИ».
 */

export type HumanSource = "crm" | "instagram";

/** «Перехватить диалог»: без срока. */
export const takenOver = (name: string) => ({ status: "manager_takeover", paused_by: "crm", paused_name: name, pause_until: null, resume_check_at: null });

/** «Вернуть ИИ». pause_until в прошлом — с этого времени ИИ снова работает (от него считается склейка серии, burst.ts). */
export const resumed = () => ({
  status: "ai_active",
  paused_by: null,
  paused_name: null,
  pause_until: new Date().toISOString(),
  resume_check_at: null,
  pause_notified_at: null,
});

/**
 * Человек ответил клиенту: отсчёт паузы начинается заново. session — строка chat_sessions целиком.
 * Статус не меняем: если диалог перехвачен, ИИ молчит и после срока паузы.
 * Возвращает отметку времени — по ней отменяется пауза, если сообщение не ушло (undoPause).
 */
export async function pauseByHuman(session: any, company: AuthCompany, source: HumanSource, name: string | null = null) {
  const at = new Date();
  const until = new Date(at.getTime() + company.settings.pause.minutes * 60_000).toISOString();
  const { error } = await createAdminClient()
    .from("chat_sessions")
    .update({
      pause_until: until,
      resume_check_at: until,
      last_human_at: at.toISOString(),
      // У перехваченного диалога остаётся имя того, кто его перехватил.
      ...(session.status === "manager_takeover" ? {} : { paused_by: source, paused_name: name }),
      ...(company.settings.flags.learning ? { learn_after: at.toISOString() } : {}),
    })
    .eq("id", session.id);
  if (error) throw new Error(`пауза не включилась: ${error.message}`);
  return at.toISOString();
}

/** Сообщение из CRM не ушло: вернуть прежнее состояние, если за это время человек не написал ещё раз. */
export async function undoPause(before: any, at: string) {
  const { paused_by, paused_name, pause_until, resume_check_at, last_human_at, learn_after } = before;
  const { error } = await createAdminClient()
    .from("chat_sessions")
    .update({ paused_by, paused_name, pause_until, resume_check_at, last_human_at, learn_after })
    .eq("id", before.id)
    .eq("last_human_at", at);
  if (error) console.error(`[pause] пауза не отменена: ${error.message}`);
}

/** ИИ сейчас молчит: диалог перехвачен или идёт мягкая пауза. */
export function aiSilent(session: { status: string; pause_until?: string | null }) {
  return session.status === "manager_takeover" || Boolean(session.pause_until && Date.parse(session.pause_until) > Date.now());
}

/**
 * Можно ли боту писать в чат прямо сейчас. Читает базу заново: пока готовился ответ, клиенту мог
 * ответить человек. humanAt — last_human_at до подготовки ответа: если он изменился, ответ устарел,
 * даже если короткая пауза уже прошла. Не смогли прочитать — не пишем: ответ повторит reply-recovery.
 */
export async function botMayWrite(sessionId: string, humanAt?: string | null) {
  // «*» — до миграции колонок паузы нет.
  const { data } = await createAdminClient().from("chat_sessions").select("*").eq("id", sessionId).maybeSingle();
  if (!data || aiSilent(data)) return false;
  return humanAt === undefined || (data.last_human_at ?? null) === humanAt;
}

// ---------------------------------------------------------------------
// «Клиент ответил, ИИ на паузе»
// ---------------------------------------------------------------------

/** Не чаще раза в 10 минут на чат: пока человек сам ведёт переписку, уведомление на каждый ответ клиента только мешает. */
const NOTIFY_GAP_MS = 10 * 60_000;

/**
 * Клиент написал во время мягкой паузы: ответственному менеджеру, иначе руководителю, иначе в группу заявок.
 * Только если пауза идёт прямо сейчас и её включило сообщение человека. Само это сообщение показываем:
 * без него кажется, что ИИ замолчал из-за клиента.
 */
export async function notifyClientWaiting(sessionId: string, company: AuthCompany, text: string) {
  try {
    const supabase = createAdminClient();
    // Заново из базы: пока расшифровывалось голосовое, пауза могла закончиться.
    const [{ data: session }, { data: human }] = await Promise.all([
      supabase.from("chat_sessions").select("*").eq("id", sessionId).maybeSingle(),
      supabase.from("messages").select("*").eq("session_id", sessionId).eq("sender", "manager").order("created_at", { ascending: false }).limit(1),
    ]);
    const cause = human?.[0];
    if (!session || session.status !== "ai_active" || !aiSilent(session)) return;
    if (!cause) return console.error(`[pause] диалог ${sessionId.slice(0, 8)}: пауза есть, а сообщения человека нет — уведомление не отправлено`);

    const { data: claimed } = await supabase
      .from("chat_sessions")
      .update({ pause_notified_at: new Date().toISOString() })
      .eq("id", session.id)
      .or(`pause_notified_at.is.null,pause_notified_at.lt.${new Date(Date.now() - NOTIFY_GAP_MS).toISOString()}`)
      .select("id");
    if (!claimed?.length) return;

    const { data: leads } = await supabase
      .from("leads")
      .select("id, manager_id, managers(telegram_id)")
      .eq("session_id", session.id)
      .eq("company_id", company.id)
      .order("created_at", { ascending: false })
      .limit(1);
    const lead: any = leads?.[0];
    const at = new Intl.DateTimeFormat("ru-RU", { timeZone: company.settings.work.tz, hour: "2-digit", minute: "2-digit" }).format(new Date(cause.created_at));
    const from = cause.source === "crm" ? `из CRM${cause.author ? ` (${cause.author})` : ""}` : "из Instagram";
    const html = [
      "💬 <b>Клиент ответил, ИИ на паузе</b>",
      `👤 ${escapeHtml(session.client_name || "Клиент")}`,
      text ? `<i>${escapeHtml(text.slice(0, 300))}</i>` : "",
      `Если вы не ответите, ИИ ответит сам через ~${Math.max(1, Math.ceil((Date.parse(session.pause_until) - Date.now()) / 60_000))} мин.`,
      "",
      `⏸ Причина паузы: в ${at} клиенту написали ${escapeHtml(from)}${cause.text ? `: «${escapeHtml(cause.text.slice(0, 150))}»` : ""}`,
    ]
      .filter((line, i) => line || i === 4)
      .join("\n");
    const button = {
      text: "Открыть чат",
      url: lead ? frontendUrl(`/leads?lead=${lead.id}`) : company.features.chat_history ? frontendUrl("/inbox") : "https://www.instagram.com/direct/inbox/",
    };

    if (lead?.manager_id) {
      const { data: users } = await supabase
        .from("app_users")
        .select("telegram_id")
        .eq("company_id", company.id)
        .eq("manager_id", lead.manager_id)
        .eq("is_active", true)
        .not("telegram_id", "is", null)
        .limit(1);
      const chat = users?.[0]?.telegram_id ?? lead.managers?.telegram_id;
      if (chat && (await sendToEmployee(chat, html, button))) return;
    }
    if (await notifyOwners(company.id, html, button)) return;
    if (company.telegram_leads) {
      const { token, group, owner } = resolveTarget(await getLeadNotifySettings());
      const chat = group ?? owner;
      if (token && chat) {
        await tgCall(token, "sendMessage", { chat_id: chat, text: html, parse_mode: "HTML", disable_web_page_preview: true, reply_markup: { inline_keyboard: [[button]] } });
      }
    }
  } catch (e: any) {
    console.error(`[pause] уведомление не отправлено: ${e?.message ?? e}`);
  }
}

/** Руководителям компании в личный Telegram. true — хотя бы одному дошло. */
export async function notifyOwners(companyId: string, html: string, button?: { text: string; url: string }) {
  const { data: owners } = await createAdminClient()
    .from("app_users")
    .select("telegram_id")
    .eq("company_id", companyId)
    .eq("role", "owner")
    .eq("is_active", true)
    .not("telegram_id", "is", null);
  let delivered = false;
  for (const o of owners ?? []) if (await sendToEmployee(o.telegram_id, html, button)) delivered = true;
  return delivered;
}
