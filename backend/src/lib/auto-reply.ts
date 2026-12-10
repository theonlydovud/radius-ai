import { queueAtomForSession } from "./atom";
import { createAdminClient } from "./supabase/server";
import { buildSystemInstruction, GeminiRateLimitError, sendToGemini } from "./gemini";
import { getHistory, getOrCreateSession, maybeCreateOrUpdateLead } from "./conversation";
import { splitPending } from "./burst";
import { accountCompany, aiBlockReason, countBotReply } from "./tenant";
import { companyAi } from "./ai-key";
import { notifyDexaAdmins } from "./dexa-bot";
import { recordSecurityEvent } from "./security";
import { sleep } from "./background";
import { aiSilent, botMayWrite } from "./pause";
import { cannedReply, langTurn, mediaParts, MEDIA_RULES } from "./media";
import { mediaReplyLanguage } from "./language";

/**
 * Ответ бота в Instagram: один ответ на все сообщения клиента, пришедшие после
 * последнего ответа. Если Gemini недоступен даже после повторов и запасных моделей,
 * клиенту ничего не пишем (никаких «сервер перегружен»): сообщение остаётся без ответа,
 * и через несколько минут его подхватит восстановление пропущенных ответов (reply-recovery).
 */

const g = globalThis as unknown as { __radiusChatQueues?: Map<string, Promise<void>> };
const queues = (g.__radiusChatQueues ??= new Map());

/** Действия по одному чату — строго по порядку, разные чаты — параллельно. */
export function enqueueChat(key: string, task: () => Promise<void>) {
  const next = (queues.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(task)
    .catch((e: any) => console.error(`[chat:${key.slice(0, 8)}] ошибка: ${e?.message ?? e}`))
    .finally(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  queues.set(key, next);
}

/** Переписка. Если вложения ещё скачиваются и расшифровываются — подождать их, но не дольше ~40 с. */
async function loadDialog(supabase: any, sessionId: string) {
  for (let i = 0; ; i++) {
    const dialog = splitPending(await getHistory(supabase, sessionId));
    if (i >= 13 || !dialog.pendingTurns.some((t) => t.media.some((m) => m.status === "processing"))) return dialog;
    await sleep(3000);
  }
}

export async function replyToPending(options: {
  accountId: string;
  clientId: string;
  /** Имя на случай, если сессию придётся создать заново. */
  clientName: string;
  tag: string;
  /** Отправить текст. Перед каждой частью спрашивает canSend; возвращает, что реально ушло. */
  send: (text: string, sessionId: string, canSend: () => Promise<boolean>) => Promise<string>;
}) {
  const { accountId, clientId, clientName, tag, send } = options;
  const supabase = createAdminClient();
  const session = await getOrCreateSession(supabase, accountId, clientId, clientName);
  if (!session || aiSilent(session)) return;
  // До чтения переписки: если человек напишет после этого, ответ устареет и не уйдёт.
  const humanAt: string | null = session.last_human_at ?? null;

  // Пробный/оплаченный период или сообщения тарифа закончились — бот молчит, сообщения клиента остаются в истории.
  const company = await accountCompany(accountId);
  const blocked = await aiBlockReason(company);
  if (blocked) {
    const why = { blocked: "компания заморожена или заблокирована DexaAI", trial: "пробный период закончился", period: "оплаченный период закончился", limit: "сообщения тарифа закончились" }[blocked];
    console.log(`${tag} компания «${company?.name}»: ${why} — ИИ не отвечает`);
    return;
  }

  const { before, pending, pendingTurns } = await loadDialog(supabase, session.id);
  if (!pending) return; // уже ответили (например, менеджер)
  const withMedia = [...before, ...pendingTurns].some((t) => t.media.length);
  // В переписке есть вложения — язык выбираем по словам клиента, а не по описаниям картинок.
  const lang = withMedia ? mediaReplyLanguage(before.map(langTurn), pendingTurns.map(langTurn)) : undefined;

  // Клиенту уже отвечал человек: ИИ продолжает от его сообщений (правило MANAGER_RULES в gemini.ts).
  const manager = Boolean(company?.settings.flags.human_pause) && before.some((t) => t.manager);

  let reply: string;
  try {
    const canned = lang && cannedReply(pendingTurns, lang);
    if (canned) reply = canned;
    else {
      const instruction = await buildSystemInstruction(pending, accountId);
      const ai = await companyAi(company?.id);
      if (!withMedia) reply = await sendToGemini(instruction, before, pending, ai, { manager });
      else reply = await replyWithMedia(`${instruction}\n\n${MEDIA_RULES}`, before, pending, ai, { parts: await mediaParts(pendingTurns), lang, manager });
    }
  } catch (err: any) {
    const reason = err instanceof GeminiRateLimitError ? "лимит Gemini (429)" : err?.message ?? err;
    // Gemini отказался отвечать по соображениям безопасности — это сигнал для модерации.
    if (/SAFETY|PROHIBITED|blocked due to/i.test(String(err?.message ?? ""))) {
      await recordSecurityEvent({ companyId: company?.id, companyName: company?.name, source: "gemini", kind: "blocked_by_ai", excerpt: pending, accountId, sessionId: session.id });
    }
    console.error(`${tag} ИИ не ответил — клиенту ничего не пишем, повторим через несколько минут: ${reason}`);
    return;
  }

  let sent: string;
  try {
    sent = await send(reply, session.id, () => botMayWrite(session.id, humanAt));
  } catch (e: any) {
    console.error(`${tag} не удалось отправить ответ: ${e?.message}`);
    throw e;
  }
  if (!sent) return console.log(`${tag} пока готовился ответ, клиенту ответил человек — ответ бота отменён`);
  console.log(`${tag} ответ отправлен (${sent.length} симв., на ${pending.split("\n").length} сообщ.)`);

  await supabase.from("messages").insert({ session_id: session.id, sender: "ai", text: sent });
  queueAtomForSession(session.id);
  await countBotReply(company, notifyDexaAdmins);
  await maybeCreateOrUpdateLead(supabase, session.id, session.client_name, [...before, { role: "user", text: pending }], sent, company);
}

/**
 * Пауза закончилась, последнее сообщение — от человека: ИИ не пишет, но заявку создаёт как обычно,
 * если данных в переписке (и в сообщениях человека) уже хватает.
 */
export async function leadAfterPause(session: any, accountId: string) {
  const company = await accountCompany(accountId);
  if (!company || (await aiBlockReason(company))) return;
  const supabase = createAdminClient();
  const history = await getHistory(supabase, session.id);
  if (history.some((t) => t.role === "user")) await maybeCreateOrUpdateLead(supabase, session.id, session.client_name, history, null, company);
}

/** Ответ с файлами. Модель не приняла сами файлы — отвечаем по расшифровкам и описаниям, бот не молчит. */
export async function replyWithMedia(
  instruction: string,
  before: { role: string; text: string }[],
  message: string,
  ai: Parameters<typeof sendToGemini>[3],
  extra: NonNullable<Parameters<typeof sendToGemini>[4]>
) {
  const history = before as Parameters<typeof sendToGemini>[1];
  try {
    return await sendToGemini(instruction, history, message, ai, extra);
  } catch (e: any) {
    if (!extra.parts?.length || e?.status !== 400) throw e;
    console.warn(`[media] модель не приняла файлы, отвечаю по тексту: ${e?.message}`);
    return sendToGemini(instruction, history, message, ai, { ...extra, parts: undefined });
  }
}
