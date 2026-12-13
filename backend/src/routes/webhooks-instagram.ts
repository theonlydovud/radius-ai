import { handleInstagramWebhook, verifyWebhookSignature } from "../lib/instagram";
import { background } from "../lib/background";

/**
 * Общий вебхук Instagram для ВСЕХ подключённых аккаунтов.
 * В Meta for Developers (Instagram → Webhooks) указывается один раз:
 *   Callback URL:  {BACKEND}/api/webhooks/instagram
 *   Verify token:  INSTAGRAM_WEBHOOK_VERIFY_TOKEN
 * Аккаунт определяется по entry.id (accounts.platform_account_id).
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");
  const expected = [process.env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || process.env.INSTAGRAM_VERIFY_TOKEN, process.env.META_WEBHOOK_VERIFY_TOKEN?.trim()].filter(Boolean);

  if (mode === "subscribe" && token && expected.includes(token)) {
    return new Response(challenge ?? "", { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyWebhookSignature(raw, req.headers.get("x-hub-signature-256"))) {
    console.warn("[webhooks/instagram] неверная подпись X-Hub-Signature-256 — проверьте INSTAGRAM_APP_SECRET");
    return new Response("Invalid signature", { status: 401 });
  }

  try {
    const body = JSON.parse(raw);
    // Диагностика: видно, что Meta вообще присылает события.
    const entries = (body?.entry ?? []) as any[];
    const events = entries.reduce((n, e) => n + (e.messaging?.length ?? e.changes?.length ?? 0), 0);
    console.log(
      `[webhooks/instagram] получено: object=${body?.object}, аккаунт(ы)=${entries.map((e) => e.id).join(",")}, событий=${events}`
    );
    // Сохранение, пауза склейки и ответ — в фоне: Meta ждёт 200 быстро, иначе повторяет доставку.
    background(handleInstagramWebhook(body), "ig");
  } catch (err) {
    console.error("[webhooks/instagram] error:", err);
  }
  // Отвечаем сразу: обработка идёт в фоне (см. handleInstagramWebhook).
  return Response.json({ ok: true });
}
