import { createAdminClient } from "./supabase/server";
import { background, sleep } from "./background";
import { lockSession, pendingUserMessages, quietLeft, replyAfterPause, unlockSession } from "./burst";
import { aiSilent } from "./pause";
import { replyNow } from "./instagram";
import { leadAfterPause } from "./auto-reply";

/**
 * Конец мягкой паузы (lib/pause.ts): человек молчит N минут.
 *   последнее сообщение от клиента — ИИ отвечает на него (и создаёт заявку, как после любого ответа);
 *   последнее от человека — ИИ ничего не пишет, но если данных в переписке уже хватает, создаёт заявку.
 *
 * Тик приходит раз в минуту, поэтому берём и паузы, которые закончатся до следующего тика, и ждём
 * нужного момента: ИИ вернётся, когда отсчёт дойдёт до нуля, а не на минуту позже. Чат обрабатывает
 * тот, кто первым снимет отметку resume_check_at. Человек написал ещё раз — отметка уже другая.
 */

const LOOKAHEAD_MS = 65_000;
/** Чат занят другим ответом — проверим ещё раз чуть позже. */
const BUSY_RETRY_MS = 30_000;

export async function schedulePauseEnds() {
  const { data, error } = await createAdminClient()
    .from("chat_sessions")
    .select("id, resume_check_at")
    .lte("resume_check_at", new Date(Date.now() + LOOKAHEAD_MS).toISOString())
    .order("resume_check_at", { ascending: true })
    .limit(500);
  if (error) throw new Error(/resume_check_at/.test(error.message) ? `${error.message} — выполните migration-human-media-mcp.sql` : error.message);
  for (const s of data ?? []) background(finishPause(s.id, s.resume_check_at), "pause-end");
  return data?.length ?? 0;
}

async function finishPause(sessionId: string, due: string) {
  // Таймер может сработать на миллисекунду раньше — ждём с небольшим запасом.
  await sleep(Math.max(0, Date.parse(due) - Date.now()) + 50);
  const supabase = createAdminClient();
  const { data: claimed, error } = await supabase
    .from("chat_sessions")
    .update({ resume_check_at: null })
    .eq("id", sessionId)
    .eq("resume_check_at", due)
    .select("*, accounts(id, platform, access_token)");
  if (error) throw new Error(error.message);
  const session: any = claimed?.[0];
  const account = session?.accounts;
  if (!session || session.status !== "ai_active" || aiSilent(session) || account?.platform !== "instagram" || !account.access_token) return;

  let busy: boolean;
  const pending = await pendingUserMessages(sessionId);
  if (pending.length) {
    // Клиент мог писать в последние секунды паузы: серия всё равно собирается в один ответ.
    const latest = pending[pending.length - 1];
    busy = (await replyAfterPause(sessionId, latest.id, () => replyNow(account, session.client_id), quietLeft(latest))) === "busy";
  } else {
    busy = !(await lockSession(sessionId));
    if (!busy) {
      try {
        await leadAfterPause(session, account.id);
      } finally {
        await unlockSession(sessionId);
      }
    }
  }
  if (busy) {
    await supabase
      .from("chat_sessions")
      .update({ resume_check_at: new Date(Date.now() + BUSY_RETRY_MS).toISOString() })
      .eq("id", sessionId)
      .is("resume_check_at", null);
  }
}
