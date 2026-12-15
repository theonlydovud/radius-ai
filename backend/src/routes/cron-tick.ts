import { timingSafeEqual } from "node:crypto";
import { runReminders } from "../lib/reminders";
import { recoverMissedReplies } from "../lib/reply-recovery";
import { refreshInstagramTokens } from "../lib/instagram";
import { ensureLeadsBotWebhook } from "../lib/lead-notify";
import { ensureDexaBotWebhook } from "../lib/dexa-bot";
import { checkTrafficSpikes } from "../lib/security";
import { background } from "../lib/background";
import { schedulePauseEnds } from "../lib/pause-end";
import { cleanupMedia } from "../lib/media";
import { cleanupSentMessages } from "../lib/instagram";
import { isLearningTime, nightStart, runLearning, sendLearningDigest } from "../lib/learning";
import { backfillAtom } from "../lib/atom";
import { flushAtomFinance } from "../lib/atom-finance";

/**
 * POST /api/cron/tick — раз в минуту. На Vercel нет постоянного процесса, поэтому всё,
 * что раньше делали таймеры сервера, запускает планировщик Supabase (pg_cron + pg_net,
 * migration-serverless.sql) с заголовком x-cron-key = CRON_SECRET:
 *   - напоминания по заявкам (контроль сроков);
 *   - ответы клиентам, оставшимся без ответа;
 *   - мягкие паузы, которые закончились или закончатся до следующего тика;
 *   - ночью (03:00 по Ташкенту) — разбор ответов человека для «Обучения»;
 *   - раз в день (09:00 по Ташкенту) — сводка «Обучения» руководителям;
 *   - раз в сутки — удаление файлов клиентов старше 30 дней;
 *   - раз в час — вебхуки ботов Telegram смотрят на нас;
 *   - раз в сутки — продление токенов Instagram (живут 60 дней);
 *   - один раз — выгрузка открытых заявок Radius в ATOM (force=atom — ещё раз);
 *   - платежи и выплаты бонусов, ещё не ушедшие в ATOM (lib/atom-finance.ts).
 * Повторный или одновременный тик безопасен: напоминания и ответы защищены отметками в базе.
 */
function authorized(req: Request) {
  const expected = process.env.CRON_SECRET ?? "";
  const got = req.headers.get("x-cron-key") ?? new URL(req.url).searchParams.get("key") ?? "";
  if (!expected || got.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

async function step(name: string, task: () => Promise<unknown>) {
  const started = Date.now();
  try {
    const result = await task();
    return { name, ok: true, ms: Date.now() - started, result: result ?? null };
  } catch (e: any) {
    console.error(`[tick] ${name}: ${e?.message ?? e}`);
    return { name, ok: false, ms: Date.now() - started, error: String(e?.message ?? e) };
  }
}

async function tick(req: Request) {
  if (!authorized(req)) return new Response("Forbidden", { status: 403 });
  const now = new Date();
  const force = new URL(req.url).searchParams.get("force");
  const tasks: Promise<unknown>[] = [step("reminders", () => runReminders(now)), step("recovery", () => recoverMissedReplies()), step("pauses", () => schedulePauseEnds())];
  // Разбор занимает минуты, а планировщик ждёт ответа меньше минуты, — поэтому в фоне.
  // force=learning — разобрать всё сейчас, не дожидаясь ночи (для проверки).
  if (isLearningTime(now) || force === "learning") background(runLearning(force === "learning" ? now : nightStart(now)), "learning");
  if ((now.getUTCHours() === 4 && now.getUTCMinutes() === 0) || force === "digest") tasks.push(step("learning-digest", () => sendLearningDigest()));
  if ((now.getUTCHours() === 22 && now.getUTCMinutes() === 15) || force === "cleanup") {
    tasks.push(step("media-cleanup", () => cleanupMedia()), step("sent-cleanup", () => cleanupSentMessages()));
  }
  if (now.getUTCMinutes() === 5 || force === "webhooks") {
    tasks.push(step("webhooks", () => Promise.all([ensureLeadsBotWebhook(), ensureDexaBotWebhook()])));
  }
  // Раз в час — всплески трафика (подозрительно много сообщений у одной компании).
  if (now.getUTCMinutes() === 30 || force === "traffic") {
    tasks.push(step("traffic", () => checkTrafficSpikes()));
  }
  if ((now.getUTCHours() === 2 && now.getUTCMinutes() === 0) || force === "instagram") {
    tasks.push(step("instagram-tokens", () => refreshInstagramTokens()));
  }
  // Выгрузка идёт дольше, чем планировщик ждёт ответа, — в фоне; после первой отметки тики её пропускают.
  if (process.env.ATOM_DEXA_KEY) background(backfillAtom(force === "atom"), "atom-backfill");
  // Платежи и выплаты бонусов, ещё не ушедшие в ATOM (давно не уходящие — раз в час).
  tasks.push(step("atom-finance", () => flushAtomFinance(now.getUTCMinutes() === 40)));
  return Response.json({ ok: true, at: now.toISOString(), steps: await Promise.all(tasks) });
}

export const POST = tick;
export const GET = tick;
