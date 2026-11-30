import { createAdminClient } from "../lib/supabase/server";
import {
  checkAuthorize,
  exchangeToken,
  issueCode,
  mcpUrl,
  OAuthError,
  redirectBack,
  registerClient,
  resourceMetadata,
  serverMetadata,
  type AuthorizeParams,
} from "../lib/mcp-auth";
import type { RouteContext } from "../index";

/**
 * OAuth коннектора Claude (lib/mcp-auth.ts). Открытые адреса MCP-сервера:
 *   GET  /.well-known/oauth-protected-resource, /.well-known/oauth-authorization-server
 *   POST /oauth/register, POST /oauth/token
 * Для нашего сайта, только руководитель:
 *   GET  /api/mcp-connect?…            → что показать на странице согласия /connect
 *   POST /api/mcp-connect { params, allow } → куда вернуться в Claude
 *   GET  /api/mcp-connections          → адрес, подключённые приложения и журнал
 *   DELETE /api/mcp-connections?id=…   → отключить приложение
 */

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

export const protectedResource = { GET: () => json(resourceMetadata()) };
export const authorizationServer = { GET: () => json(serverMetadata()) };

export const register = {
  async POST(req: Request) {
    const result = registerClient(await req.json().catch(() => null));
    if ("error" in result) return json({ error: "invalid_redirect_uri", error_description: result.error }, 400);
    return json(result, 201);
  },
};

export const tokenEndpoint = {
  async POST(req: Request) {
    try {
      return json(await exchangeToken(new URLSearchParams(await req.text())));
    } catch (e: any) {
      if (e instanceof OAuthError) return json({ error: e.code, error_description: e.message }, 400);
      console.error(`[mcp] токен: ${e?.message ?? e}`);
      return json({ error: "server_error" }, 500);
    }
  },
};

const KEYS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"] as const;
const pick = (get: (k: string) => unknown) =>
  Object.fromEntries(KEYS.map((k) => [k, typeof get(k) === "string" ? (get(k) as string) : undefined])) as AuthorizeParams;

const off = (ctx: RouteContext) =>
  ctx.auth!.company.settings.flags.mcp ? null : json({ error: "Подключение Claude сейчас отключено администрацией DexaAI.", code: "not_available" }, 403);

export const connect = {
  GET(req: Request, ctx: RouteContext) {
    const closed = off(ctx);
    if (closed) return closed;
    const q = new URL(req.url).searchParams;
    const r = checkAuthorize(pick((k) => q.get(k)));
    if ("error" in r) return json({ error: r.error }, 400);
    return json({ data: { client: r.client.n, host: new URL(r.redirect).host, company: ctx.auth!.company.name, user: ctx.auth!.name, leads: ctx.auth!.company.features.mcp_data } });
  },
  async POST(req: Request, ctx: RouteContext) {
    const closed = off(ctx);
    if (closed) return closed;
    const body = await req.json().catch(() => ({}));
    const params = pick((k) => body.params?.[k]);
    const r = checkAuthorize(params);
    if ("error" in r) return json({ error: r.error }, 400);
    if (body.allow !== true) return json({ data: { redirect: redirectBack(r.redirect, { error: "access_denied", state: params.state }) } });
    // Вошли от лица сотрудника или владельцем платформы — кука та же, а роль всё равно должна быть «руководитель».
    if (ctx.auth!.role !== "owner") return json({ error: "Подключить Claude может только руководитель." }, 403);
    try {
      return json({ data: { redirect: await issueCode(ctx.auth!, params, r.client, r.redirect) } });
    } catch (e: any) {
      return json({ error: e?.message ?? "Не удалось подключить." }, 500);
    }
  },
};

export const connections = {
  async GET(_req: Request, ctx: RouteContext) {
    const closed = off(ctx);
    if (closed) return closed;
    const supabase = createAdminClient();
    const companyId = ctx.auth!.company.id;
    const [apps, log] = await Promise.all([
      supabase.from("mcp_connections").select("id, client_name, user_name, created_at, last_used_at").eq("company_id", companyId).is("revoked_at", null).order("created_at", { ascending: false }),
      supabase.from("mcp_log").select("id, created_at, user_name, tool, ok, change").eq("company_id", companyId).order("created_at", { ascending: false }).limit(50),
    ]);
    const error = apps.error ?? log.error;
    if (error) return json({ error: /mcp_/.test(error.message) ? "Выполните migration-human-media-mcp.sql в Supabase." : error.message }, 500);
    return json({ data: { url: mcpUrl(), apps: apps.data, log: log.data, leads: ctx.auth!.company.features.mcp_data, leads_off: ctx.auth!.company.off.includes("mcp_data") } });
  },
  async DELETE(req: Request, ctx: RouteContext) {
    const id = new URL(req.url).searchParams.get("id") ?? "";
    const { data, error } = await createAdminClient()
      .from("mcp_connections")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", id)
      .eq("company_id", ctx.auth!.company.id)
      .select("id");
    if (error) return json({ error: error.message }, 500);
    return data?.length ? json({ ok: true }) : json({ error: "Подключение не найдено." }, 404);
  },
};
