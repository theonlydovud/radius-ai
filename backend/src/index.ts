import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { frontendUrl } from "./lib/urls";
import { refreshInstagramTokens } from "./lib/instagram";
import { startReplyRecovery } from "./lib/reply-recovery";
import { startReminders } from "./lib/reminders";
import { schedulePauseEnds } from "./lib/pause-end";
import { isLearningTime, nightStart, runLearning } from "./lib/learning";
import { ensureLeadsBotWebhook } from "./lib/lead-notify";
import { sessionUser, type AuthUser } from "./lib/auth";
import type { Feature } from "./lib/plans";
import { closedError } from "./lib/switches";

import * as accounts from "./routes/accounts";
import * as assistant from "./routes/assistant";
import * as cabinet from "./routes/cabinet";
import * as signup from "./routes/signup";
import { ensureDexaBotWebhook } from "./lib/dexa-bot";
import * as accountsTest from "./routes/accounts-test";
import * as authInstagram from "./routes/auth-instagram";
import * as authInstagramCallback from "./routes/auth-instagram-callback";
import * as authSession from "./routes/auth-session";
import * as chat from "./routes/chat";
import * as health from "./routes/health";
import * as instagramConfig from "./routes/instagram-config";
import * as instagramTester from "./routes/instagram-tester";
import * as instagramDeauthorize from "./routes/instagram-deauthorize";
import * as knowledge from "./routes/knowledge";
import * as leads from "./routes/leads";
import * as leadsStats from "./routes/leads-stats";
import * as managers from "./routes/managers";
import * as leadsId from "./routes/leads-id";
import * as messages from "./routes/messages";
import * as plans from "./routes/plans";
import * as platform from "./routes/platform";
import * as finance from "./routes/finance";
import * as seller from "./routes/seller";
import * as companySettings from "./routes/company-settings";
import * as profileTelegram from "./routes/profile-telegram";
import * as rules from "./routes/rules";
import * as aiRole from "./routes/ai-role";
import * as cronTick from "./routes/cron-tick";
import * as sessions from "./routes/sessions";
import * as sessionsId from "./routes/sessions-id";
import * as telegramLeadsBot from "./routes/telegram-leads-bot";
import * as settingsLeadNotifications from "./routes/settings-lead-notifications";
import * as webhooksInstagram from "./routes/webhooks-instagram";
import * as webhooksInstagramAccount from "./routes/webhooks-instagram-account";
import * as mcp from "./routes/mcp";
import * as mcpOauth from "./routes/mcp-oauth";
import * as learning from "./routes/learning";
import * as files from "./routes/files";
import * as aiVersions from "./routes/ai-versions";

/**
 * Backend DexaAI (деплой на Render). Хендлеры в routes/* — в формате Route Handlers:
 * `(req: Request, { params, auth }) => Response`, их подключает mount().
 *
 * Доступ: все /api/* требуют входа (куки dexa_u), кроме вебхуков, health и шагов входа.
 * Данные разделены по компаниям: каждый хендлер читает и пишет только данные auth.company.id
 * (см. lib/tenant.ts). Компания на пробном периоде работает полностью, после его конца — только кабинет.
 * Руководитель (owner) может всё; супер-админ (admin) — все заявки, их переписку и статистику;
 * менеджер — только свои заявки, их переписку и показатели.
 */

export type RouteContext = { params: any; auth?: AuthUser };
type Handler = (req: Request, ctx: RouteContext) => Response | Promise<Response>;
const METHODS = ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"] as const;

const app = new Hono<{ Variables: { auth?: AuthUser } }>();

// Фронтенд ходит через rewrites Vercel (same-origin), CORS нужен только
// если кто-то вызывает API напрямую из браузера с другого домена.
app.use(
  "/api/*",
  cors({ origin: process.env.FRONTEND_URL ? frontendUrl() : "*", credentials: true })
);

/** Без входа: вызывают Meta/Telegram/Render или это сами шаги входа. */
const PUBLIC_PATHS = new Set([
  "/api/health",
  "/api/plans",
  // Владелец платформы: проверка — внутри (кука владельца, иначе 404).
  "/api/platform/companies",
  "/api/platform/enter",
  "/api/platform/exit",
  "/api/platform/overview",
  "/api/platform/action",
  "/api/platform/security",
  "/api/platform/features",
  "/api/platform/finance",
  "/api/platform/payments",
  "/api/platform/invoices",
  "/api/platform/sellers",
  "/api/platform/payouts",
  "/api/platform/expenses",
  "/api/platform/payment-details",
  "/api/platform/promo",
  // Продавец: проверка — внутри (своя кука продавца).
  "/api/seller",
  "/api/seller/action",
  "/api/auth/me",
  "/api/auth/login",
  "/api/auth/select",
  "/api/auth/logout",
  "/api/auth/instagram/callback",
  "/api/instagram/deauthorize",
  "/api/instagram/data-deletion",
  "/api/telegram/leads-bot",
  "/api/telegram/dexa-bot",
  // Планировщик Supabase; ключ проверяет сам маршрут (CRON_SECRET).
  "/api/cron/tick",
  "/api/signup/start",
  "/api/signup/status",
  "/api/signup/complete",
]);
// Счёт по секретной ссылке — без входа.
const PUBLIC_PREFIXES = ["/api/webhooks/", "/api/invoice/"];

/** Заявки и статистика: всё, что есть у менеджера и супер-админа. Чьи именно заявки — решают сами хендлеры. */
function leadsAllowed(method: string, path: string) {
  if (method === "GET" && (path === "/api/leads" || path === "/api/leads/stats" || path === "/api/messages")) return true;
  // Ответить клиенту из чата заявки (только в своих диалогах — проверяет routes/messages.ts).
  if (method === "POST" && (path === "/api/messages" || path === "/api/messages/resume")) return true;
  if (method === "POST" && path === "/api/leads") return true;
  // Файлы заявок: загрузить и открыть (в чьих заявках — проверяет routes/files.ts и PATCH заявки).
  if ((method === "POST" && path === "/api/files") || (method === "GET" && /^\/api\/files\/[^/]+\/[^/]+$/.test(path))) return true;
  return method === "PATCH" && /^\/api\/leads\/[^/]+$/.test(path) && path !== "/api/leads/stats";
}

/**
 * Что из API закрыто тарифом. Смена ответственного (PATCH /api/leads/:id с manager_id)
 * проверяется в самом хендлере — по телу запроса.
 */
function featureFor(method: string, path: string): Feature | null {
  if (path.startsWith("/api/assistant")) return "assistant";
  if (path === "/api/leads/stats") return "stats";
  if (method === "POST" && path === "/api/leads") return "manual_leads";
  if (path.startsWith("/api/sessions") || (method === "POST" && path === "/api/messages")) return "chat_history";
  if (path === "/api/managers" && method !== "GET") return "lead_transfer";
  return null;
}

function allowed(role: string, method: string, path: string) {
  if (role === "owner") return true;
  // Привязать свой Telegram для напоминаний может каждый.
  if (path === "/api/profile/telegram") return true;
  // Супер-админу нужен список менеджеров для фильтра и смены ответственного — только чтение.
  if (role === "admin" && method === "GET" && path === "/api/managers") return true;
  return leadsAllowed(method, path);
}

app.use("/api/*", async (c, next) => {
  const path = c.req.path.replace(/\/+$/, "") || "/";
  if (c.req.method === "OPTIONS" || PUBLIC_PATHS.has(path) || PUBLIC_PREFIXES.some((p) => path.startsWith(p))) {
    return next();
  }
  const user = await sessionUser(c.req.raw);
  if (!user) return c.json({ error: "Войдите в аккаунт.", code: "unauthorized" }, 401);
  // Пробный период закончился: остаётся только кабинет компании (анкета и заявка на подключение).
  if (user.company.status === "expired" && !path.startsWith("/api/cabinet")) {
    return c.json({ error: "Пробный период закончился.", code: "trial_ended" }, 403);
  }
  if (user.company.status === "active" && path.startsWith("/api/cabinet")) {
    return c.json({ error: "Кабинет нужен только на пробном периоде.", code: "forbidden" }, 403);
  }
  // Бот заявок с Telegram-группой — отдельная услуга.
  if (path.startsWith("/api/settings/lead-notifications") && !user.company.telegram_leads) {
    return c.json({ error: "Уведомления о заявках в Telegram подключаются отдельно.", code: "not_available" }, 403);
  }
  const feature = featureFor(c.req.method, path);
  if (feature && !user.company.features[feature]) {
    return c.json(closedError(user.company, feature), 403);
  }
  if (!allowed(user.role, c.req.method, path)) {
    return c.json({ error: "Это доступно только руководителю.", code: "forbidden" }, 403);
  }
  c.set("auth", user);
  return next();
});

function mount(path: string, mod: Partial<Record<(typeof METHODS)[number], Handler>>) {
  for (const method of METHODS) {
    const handler = mod[method];
    if (handler) app.on(method, path, (c) => handler(c.req.raw, { params: c.req.param(), auth: c.get("auth") }));
  }
}

mount("/api/health", health);
mount("/health", health);
mount("/ping", health);
mount("/api/auth/me", authSession.me);
mount("/api/auth/login", authSession.login);
mount("/api/auth/select", authSession.select);
mount("/api/auth/logout", authSession.logout);
mount("/api/accounts", accounts);
mount("/api/assistant", assistant.chat);
mount("/api/signup/start", signup.start);
mount("/api/signup/status", signup.status);
mount("/api/signup/complete", signup.complete);
mount("/api/telegram/dexa-bot", signup.webhook);
mount("/api/cabinet", cabinet.company);
mount("/api/cabinet/connect", cabinet.connect);
mount("/api/cabinet/promo", cabinet.promo);
mount("/api/assistant/transcribe", assistant.transcribe);
mount("/api/accounts/:id/test", accountsTest);
mount("/api/auth/instagram", authInstagram);
mount("/api/auth/instagram/callback", authInstagramCallback);
mount("/api/instagram/config", instagramConfig);
mount("/api/instagram/tester", instagramTester);
mount("/api/instagram/deauthorize", instagramDeauthorize);
mount("/api/instagram/data-deletion", instagramDeauthorize);
mount("/api/chat", chat);
mount("/api/knowledge", knowledge);
mount("/api/leads", leads);
mount("/api/leads/stats", leadsStats);
mount("/api/managers", managers);
mount("/api/leads/:id", leadsId);
mount("/api/messages", messages);
mount("/api/messages/resume", messages.resume);
mount("/api/learning", learning);
mount("/api/files", files);
mount("/api/files/:leadId/:fileId", files);
mount("/api/ai-versions", aiVersions);
mount("/api/mcp-connect", mcpOauth.connect);
mount("/api/mcp-connections", mcpOauth.connections);
mount("/api/plans", plans);
mount("/api/platform/companies", platform.companies);
mount("/api/platform/enter", platform.enter);
mount("/api/platform/exit", platform.exit);
mount("/api/platform/overview", platform.overview);
mount("/api/platform/action", platform.action);
mount("/api/platform/security", platform.security);
mount("/api/platform/features", platform.features);
mount("/api/platform/finance", finance.finance);
mount("/api/platform/payments", finance.payments);
mount("/api/platform/invoices", finance.invoices);
mount("/api/platform/sellers", finance.sellers);
mount("/api/platform/payouts", finance.payouts);
mount("/api/platform/expenses", finance.expenses);
mount("/api/platform/payment-details", finance.paymentDetails);
mount("/api/platform/promo", finance.promo);
mount("/api/seller", seller.dashboard);
mount("/api/seller/action", seller.action);
mount("/api/invoice/:token", seller.publicInvoice);
mount("/api/settings/company", companySettings);
mount("/api/profile/telegram", profileTelegram);
mount("/api/rules", rules);
mount("/api/ai-role", aiRole);
mount("/api/cron/tick", cronTick);
mount("/api/sessions", sessions);
mount("/api/sessions/:id", sessionsId);
mount("/api/settings/lead-notifications", settingsLeadNotifications);
mount("/api/telegram/leads-bot", telegramLeadsBot);
mount("/api/webhooks/instagram", webhooksInstagram);
mount("/api/webhooks/instagram/:accountId", webhooksInstagramAccount);
// MCP-сервер для Claude — https://api.dexa.uz/mcp. Вне /api: вход не по кукам, а по OAuth-токену.
// Метаданные — и по адресу с путём (RFC 9728), и по общему: Claude пробует оба.
mount("/mcp", mcp);
mount("/.well-known/oauth-protected-resource/mcp", mcpOauth.protectedResource);
mount("/.well-known/oauth-protected-resource", mcpOauth.protectedResource);
mount("/.well-known/oauth-authorization-server", mcpOauth.authorizationServer);
mount("/oauth/register", mcpOauth.register);
mount("/oauth/token", mcpOauth.tokenEndpoint);

app.get("/", (c) => c.json({ ok: true, service: "dexa-ai-backend" }));
app.notFound((c) => c.json({ error: "Not found" }, 404));
app.onError((err, c) => {
  console.error(`[http] ${c.req.method} ${c.req.path}:`, err);
  return c.json({ error: "Внутренняя ошибка сервера." }, 500);
});

// Vercel: функция без постоянного процесса — приложение отдаём как есть, а таймеры
// (напоминания, восстановление ответов, токены, вебхуки) запускает /api/cron/tick.
export default app;

if (!process.env.VERCEL) startServer();

function startServer() {
const port = Number(process.env.PORT || 4000);
serve({ fetch: app.fetch, port }, () => {
  console.log(`[http] backend listening on :${port}`);

  // Долгие токены Instagram живут 60 дней — продлеваем раз в сутки.
  const refreshIg = () => refreshInstagramTokens().catch((e) => console.error("[ig] token refresh failed:", e?.message ?? e));
  setTimeout(refreshIg, 60_000);
  setInterval(refreshIg, 24 * 60 * 60 * 1000).unref();

  startReplyRecovery();
  // То, что на Vercel делает /api/cron/tick: концы мягких пауз и ночной разбор для «Обучения».
  setInterval(() => {
    const now = new Date();
    schedulePauseEnds().catch((e) => console.error("[pause-end]", e?.message ?? e));
    if (isLearningTime(now)) runLearning(nightStart(now)).catch((e) => console.error("[learning]", e?.message ?? e));
  }, 60_000).unref();
  // Напоминания логистам по заявкам (рабочее время компании).
  startReminders();

  // Нажатия «✅ Ishga oldim» приходят на вебхук бота заявок.
  ensureLeadsBotWebhook().catch((e) => console.error("[leads-bot] вебхук не настроен:", e?.message ?? e));
  // Регистрация и вход через бота DexaAI.
  ensureDexaBotWebhook().catch((e) => console.error("[dexa-bot] вебхук не настроен:", e?.message ?? e));
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
}
