import { screen } from "../lib/security";
import { runAssistant, transcribeAudio, type AssistantMessage } from "../lib/assistant";
import { GeminiRateLimitError } from "../lib/gemini";
import type { RouteContext } from "../index";
import { ownsAccount } from "../lib/tenant";
import { MAX_FILE_BYTES } from "../lib/files";
import type { AssistantFile } from "../lib/office-text";

/**
 * ИИ-ассистент панели руководителя (доступ — только owner, см. index.ts).
 *   POST /api/assistant             { message, history?, account_id? } → { reply, actions }
 *        С файлами — multipart: поле payload (тот же JSON) и files. Файлы уходят в Gemini; сохраняются,
 *        только если ассистента просят прикрепить их к заявке. Весь запрос — до 4,4 МБ (больше Vercel не пропустит).
 *   POST /api/assistant/transcribe  { audio: base64, mime }            → { text }
 */

const BUSY = "Сейчас большая нагрузка на ИИ, повторите через минуту.";

export const chat = {
  async POST(req: Request, ctx: RouteContext) {
    const auth = ctx.auth!;
    let body: any = {};
    const files: AssistantFile[] = [];
    if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await req.formData().catch(() => null);
      if (!form) return Response.json({ error: "Файлы не дошли. Попробуйте ещё раз." }, { status: 400 });
      try {
        body = JSON.parse(String(form.get("payload") ?? "{}"));
      } catch {
        body = {};
      }
      if (form.getAll("files").length && !auth.company.settings.flags.files) {
        return Response.json({ error: "Файлы сейчас отключены администрацией DexaAI.", code: "feature_off" }, { status: 403 });
      }
      for (const f of form.getAll("files").slice(0, 5)) {
        if (typeof f === "string") continue;
        files.push({ name: f.name || "file", mime: (f.type || "").split(";")[0].toLowerCase(), buf: Buffer.from(await f.arrayBuffer()) });
      }
      if (files.reduce((n, f) => n + f.buf.length, 0) > MAX_FILE_BYTES) return Response.json({ error: "Файлы больше 4,4 МБ." }, { status: 413 });
    } else body = await req.json().catch(() => ({}));
    const message = String(body.message ?? "").trim().slice(0, 2000);
    if (!message && !files.length) return Response.json({ error: "Пустой запрос." }, { status: 400 });
    const history: AssistantMessage[] = Array.isArray(body.history)
      ? body.history.filter((m: any) => (m?.role === "user" || m?.role === "model") && typeof m.text === "string").map((m: any) => ({ role: m.role, text: m.text.slice(0, 4000) }))
      : [];
    const accountId = (await ownsAccount(auth.company.id, body.account_id)) ? (body.account_id as string) : null;
    if (!auth.platform && message) await screen(message, { companyId: auth.company.id, companyName: auth.company.name, source: "assistant", accountId });
    try {
      return Response.json({ data: await runAssistant(auth, history, message, accountId, files) });
    } catch (e: any) {
      console.error("[assistant] ошибка:", e?.message ?? e);
      return Response.json({ error: e instanceof GeminiRateLimitError ? BUSY : "Ассистент не смог ответить. Попробуйте ещё раз." }, { status: 502 });
    }
  },
};

const AUDIO_TYPES = /^audio\/(webm|ogg|mp4|mpeg|wav|x-wav|aac|mp3)(;.*)?$/;
const MAX_AUDIO_BYTES = 3_000_000; // ~3 МБ — несколько минут речи в opus

export const transcribe = {
  async POST(req: Request, ctx: RouteContext) {
    const body = await req.json().catch(() => ({}));
    const audio = String(body.audio ?? "");
    const mime = String(body.mime ?? "audio/webm");
    if (!audio || !AUDIO_TYPES.test(mime)) return Response.json({ error: "Нет записи." }, { status: 400 });
    if ((audio.length * 3) / 4 > MAX_AUDIO_BYTES) return Response.json({ error: "Запись слишком длинная." }, { status: 413 });
    try {
      return Response.json({ data: { text: await transcribeAudio(audio, mime.split(";")[0], ctx.auth!.company.id) } });
    } catch (e: any) {
      console.error("[assistant] расшифровка:", e?.message ?? e);
      return Response.json({ error: e instanceof GeminiRateLimitError ? BUSY : "Не удалось распознать голос." }, { status: 502 });
    }
  },
};
