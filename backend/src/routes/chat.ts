import { screen } from "../lib/security";
import { buildSystemInstruction, GeminiRateLimitError, sendToGemini } from "../lib/gemini";
import { createAdminClient } from "../lib/supabase/server";
import type { SandboxChatMessage } from "../types";
import { ownsAccount } from "../lib/tenant";
import { companyAi } from "../lib/ai-key";
import type { RouteContext } from "../index";
import { analyzeFile, cannedReply, inlineParts, langTurn, MAX_IMAGES, MEDIA_RULES, modelText, type MediaItem, type MediaTurn } from "../lib/media";
import { mediaReplyLanguage } from "../lib/language";
import { replyWithMedia } from "../lib/auto-reply";

// Задержка перед ответом ИИ, чтобы поведение в песочнице совпадало с
// продакшн-ботом (там задержка имитирует "живой" набор текста).
const MIN_DELAY_MS = 2500;
const MAX_DELAY_MS = 3000;

function randomDelay() {
  const ms = MIN_DELAY_MS + Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Все файлы одной проверки вместе: Vercel принимает запрос примерно до 4,48 МБ, а base64 увеличивает файлы на треть. */
const MAX_UPLOAD_BYTES = 3_200_000;

/** Файлы из песочницы разбираются так же, как вложения из Instagram. */
async function sandboxFiles(files: unknown, companyId: string) {
  const list = (Array.isArray(files) ? files : []).slice(0, 10).map((f: any) => ({
    mime: String(f?.mime ?? "").split(";")[0].toLowerCase(),
    buf: Buffer.from(String(f?.data ?? ""), "base64"),
  }));
  if (list.reduce((n, f) => n + f.buf.length, 0) > MAX_UPLOAD_BYTES) return null;
  let images = 0;
  return Promise.all(
    list.map(async (f) => {
      const kind = f.mime.startsWith("image/") ? ("image" as const) : f.mime.startsWith("video/") ? ("video" as const) : f.mime.startsWith("audio/") ? ("voice" as const) : ("file" as const);
      const item: MediaItem =
        kind === "video"
          ? { kind, status: "unsupported" }
          : kind === "file" || !f.buf.length
            ? { kind, status: "failed" }
            : { kind, ...(await analyzeFile(kind, f.buf, f.mime, companyId, kind !== "image" || ++images <= MAX_IMAGES)) };
      return { item, buf: f.buf };
    })
  );
}

export async function POST(req: Request, ctx: RouteContext) {
  try {
    const body = await req.json();
    let message: string = typeof body.message === "string" ? body.message : "";
    const history: SandboxChatMessage[] = body.history ?? [];
    const company = ctx.auth!.company.id;
    let accountId: string | null = (await ownsAccount(company, body.account_id)) ? body.account_id : null;
    // Без аккаунта правила и знания всех аккаунтов смешались бы в одну инструкцию — берём первый аккаунт компании.
    if (!accountId) {
      const { data } = await createAdminClient().from("accounts").select("id").eq("platform", "instagram").eq("company_id", company).order("created_at").limit(1);
      accountId = data?.[0]?.id ?? null;
    }
    if (!accountId) {
      return Response.json({ error: "Сначала подключите Instagram-аккаунт и заполните его базу знаний." }, { status: 400 });
    }
    if (!ctx.auth!.platform) await screen(String(message ?? ""), { companyId: company, companyName: ctx.auth!.company.name, source: "playground", accountId });

    const withMedia = ctx.auth!.company.settings.flags.media;
    const files = withMedia ? await sandboxFiles(body.files, company) : [];
    if (!files) return Response.json({ error: "Файлы слишком большие: вместе до 3 МБ." }, { status: 413 });
    const media = files.map((f) => f.item);
    const said = media.filter((m) => m.kind === "voice").map((m) => m.text);
    const raw = [message, ...said].filter(Boolean).join("\n");
    if (!raw && !media.length) {
      return Response.json(
        { error: "Поле message обязательно." },
        { status: 400 }
      );
    }

    if (media.length || history.some((h) => h.media?.length)) {
      const before: MediaTurn[] = history.map((h) => ({ role: h.role, raw: h.text, media: h.media ?? [], text: modelText(h.text, h.media) }));
      const turn: MediaTurn = { role: "user", raw, media, text: modelText(raw, media) };
      const lang = mediaReplyLanguage(before.map(langTurn), [turn].map(langTurn));
      const parts = inlineParts(files.filter((f) => f.item.status === "ok").map((f) => ({ mime: f.item.mime!, buf: f.buf })));
      const reply =
        cannedReply([turn], lang) ??
        (await replyWithMedia(`${await buildSystemInstruction(turn.text, accountId)}\n\n${MEDIA_RULES}`, before, turn.text, await companyAi(company), { parts, lang }));
      // text и media — чтобы показать расшифровку и передать вложения в истории следующего сообщения.
      return Response.json({ reply, text: raw, media });
    }
    message = raw;

    // Системные инструкции целиком собираются из БД (system_rules + knowledge).
    const systemInstruction = await buildSystemInstruction(message, accountId);

    const [replyText] = await Promise.all([
      sendToGemini(systemInstruction, history, message, await companyAi(company)),
      randomDelay(),
    ]);

    return Response.json({ reply: replyText });
  } catch (err) {
    if (err instanceof GeminiRateLimitError) {
      // Защита от ошибки 429: не роняем систему, отдаём понятное сообщение.
      return Response.json(
        {
          reply:
            "Слишком большая нагрузка на сервера, повторите попытку через 1-2 минуты.",
          rateLimited: true,
        },
        { status: 200 }
      );
    }

    console.error("[api/chat] error:", err);
    return Response.json(
      { error: "Внутренняя ошибка сервера. Попробуйте ещё раз." },
      { status: 500 }
    );
  }
}
