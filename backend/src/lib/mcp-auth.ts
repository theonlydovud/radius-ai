import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "./supabase/server";
import { companyInfo, findUser, type AuthCompany, type AuthUser } from "./auth";
import { isPlatformAdmin } from "./platform";
import { frontendUrl } from "./urls";

/**
 * Вход для коннектора Claude: OAuth 2.1 (PKCE S256, динамическая регистрация RFC 7591,
 * метаданные RFC 8414 и RFC 9728, параметр resource RFC 8707).
 *
 *   Claude → MCP без токена → 401 со ссылкой на метаданные → /oauth/register → страница /connect
 *   на нашем сайте (вход, кабинет, «Разрешить») → одноразовый код → /oauth/token → токены.
 *
 * Токен привязан к одному кабинету и одному руководителю, и оба проверяются при КАЖДОМ запросе:
 * сотрудника отключили или сменили роль — доступ пропал. В базе только хеши токенов и кодов.
 */

const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_S = 3600;

const trim = (url: string) => url.trim().replace(/\/+$/, "");
/** Адрес MCP-сервера: его вводят в Claude, он же resource. */
export const mcpUrl = () => trim(process.env.MCP_URL || "https://api.dexa.uz/mcp");
/** Сервер авторизации (issuer): тот же домен, без пути. */
const issuer = () => new URL(mcpUrl()).origin;

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const token = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;

// ---------------------------------------------------------------------
// Метаданные
// ---------------------------------------------------------------------

export const resourceMetadata = () => ({
  resource: mcpUrl(),
  authorization_servers: [issuer()],
  bearer_methods_supported: ["header"],
  resource_name: "DexaAI",
});

export const serverMetadata = () => ({
  issuer: issuer(),
  authorization_endpoint: frontendUrl("/connect"),
  token_endpoint: `${issuer()}/oauth/token`,
  registration_endpoint: `${issuer()}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
});

/** 401, по которому Claude находит страницу входа. */
export const unauthorized = () =>
  new Response(JSON.stringify({ error: "invalid_token" }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${issuer()}/.well-known/oauth-protected-resource/mcp"`,
    },
  });

// ---------------------------------------------------------------------
// Регистрация приложения
// ---------------------------------------------------------------------

/**
 * Куда можно вернуть код: только Claude (claude.ai, claude.com) и Claude Code на этом же компьютере.
 * Регистрация открыта всем, поэтому без этого списка кто угодно мог бы назваться «Claude», прислать
 * руководителю ссылку на подключение и получить код себе.
 */
export function allowedRedirect(uri: string) {
  if (uri === "https://claude.ai/api/mcp/auth_callback" || uri === "https://claude.com/api/mcp/auth_callback") return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
}

/** Совпадают ли адреса; у Claude Code порт каждый раз новый, поэтому на localhost порт не сравниваем. */
function sameRedirect(a: string, b: string) {
  if (a === b) return true;
  if (!allowedRedirect(a) || !a.startsWith("http://") || !allowedRedirect(b) || !b.startsWith("http://")) return false;
  const [x, y] = [new URL(a), new URL(b)];
  return x.hostname === y.hostname && x.pathname === y.pathname && x.search === y.search;
}

// client_id — сами данные регистрации с нашей подписью. Таблица клиентов не нужна, и её нельзя засорить.
const sign = (body: string) =>
  createHmac("sha256", `dexa-mcp-client:${process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || ""}`).update(body).digest("base64url");

type Client = { n: string; r: string[] };

function readClient(clientId: string): Client | null {
  const [body, sig] = clientId.split(".");
  if (!body || !sig) return null;
  const [got, want] = [Buffer.from(sig), Buffer.from(sign(body))];
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
}

/** RFC 7591. Возвращает ответ регистрации или текст ошибки. */
export function registerClient(body: any): { error: string } | Record<string, unknown> {
  const uris: unknown[] = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || uris.length > 5 || !uris.every((u) => typeof u === "string" && u.length < 300 && allowedRedirect(u))) {
    return { error: "redirect_uris: only Claude callback URLs are allowed" };
  }
  const name = String(body.client_name ?? "Claude").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 60) || "Claude";
  const data = Buffer.from(JSON.stringify({ n: name, r: uris })).toString("base64url");
  return {
    client_id: `${data}.${sign(data)}`,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

// ---------------------------------------------------------------------
// Согласие руководителя → код
// ---------------------------------------------------------------------

export type AuthorizeParams = Record<"client_id" | "redirect_uri" | "response_type" | "code_challenge" | "code_challenge_method" | "state" | "resource", string | undefined>;

/** Проверить запрос на подключение. Ошибку показываем на странице, а не отправляем на непроверенный адрес. */
export function checkAuthorize(p: AuthorizeParams): { error: string } | { client: Client; redirect: string } {
  const client = readClient(p.client_id ?? "");
  const redirect = p.redirect_uri ?? "";
  if (!client || !allowedRedirect(redirect) || !client.r.some((r) => sameRedirect(r, redirect))) {
    return { error: "Неверная ссылка подключения. Удалите коннектор в Claude и добавьте его заново." };
  }
  if (p.response_type !== "code" || p.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(p.code_challenge ?? "")) {
    return { error: "Приложение прислало неполный запрос (нужен PKCE S256)." };
  }
  if (p.resource && trim(p.resource) !== mcpUrl()) return { error: "Ссылка подключения ведёт не на DexaAI." };
  return { client, redirect };
}

export function redirectBack(redirect: string, params: Record<string, string | undefined>) {
  const url = new URL(redirect);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
}

/** Руководитель нажал «Разрешить»: одноразовый код на 5 минут. */
export async function issueCode(auth: AuthUser, p: AuthorizeParams, client: Client, redirect: string) {
  const supabase = createAdminClient();
  const code = token("dxc");
  await supabase.from("mcp_codes").delete().lt("expires_at", new Date().toISOString());
  const { error } = await supabase.from("mcp_codes").insert({
    code_hash: sha256(code),
    client_id: p.client_id,
    client_name: client.n,
    redirect_uri: redirect,
    code_challenge: p.code_challenge,
    company_id: auth.company.id,
    user_id: auth.id,
    user_name: auth.name,
    expires_at: new Date(Date.now() + CODE_TTL_MS).toISOString(),
  });
  if (error) throw new Error(/mcp_codes/.test(error.message) ? "Выполните migration-human-media-mcp.sql в Supabase." : error.message);
  return redirectBack(redirect, { code, state: p.state, iss: issuer() });
}

// ---------------------------------------------------------------------
// Токены
// ---------------------------------------------------------------------

/** Ошибка OAuth: code — по RFC 6749 (Claude ждёт именно invalid_grant, чтобы запросить вход заново). */
export class OAuthError extends Error {
  constructor(readonly code: "invalid_grant" | "invalid_request" | "invalid_target" | "unsupported_grant_type", message: string) {
    super(message);
  }
}

function newTokens() {
  const access = token("dxa");
  const refresh = token("dxr");
  return {
    row: {
      access_hash: sha256(access),
      access_expires_at: new Date(Date.now() + ACCESS_TTL_S * 1000).toISOString(),
      refresh_hash: sha256(refresh),
      last_used_at: new Date().toISOString(),
    },
    response: { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh },
  };
}

export async function exchangeToken(form: URLSearchParams) {
  const supabase = createAdminClient();
  const get = (k: string) => form.get(k) ?? "";
  if (get("resource") && trim(get("resource")) !== mcpUrl()) throw new OAuthError("invalid_target", "unknown resource");

  if (get("grant_type") === "authorization_code") {
    // Удаляем и читаем одним запросом: код сработает только один раз.
    const { data: c, error } = await supabase.from("mcp_codes").delete().eq("code_hash", sha256(get("code"))).select("*").maybeSingle();
    if (error) throw new Error(error.message);
    if (
      !c ||
      Date.parse(c.expires_at) < Date.now() ||
      c.client_id !== get("client_id") ||
      c.redirect_uri !== get("redirect_uri") ||
      !/^[\w.~-]{43,128}$/.test(get("code_verifier")) ||
      sha256(get("code_verifier")) !== c.code_challenge ||
      !(await ownerOf(c))
    ) {
      throw new OAuthError("invalid_grant", "code is invalid or expired");
    }
    const t = newTokens();
    const { company_id, user_id, user_name, client_id, client_name } = c;
    const { error: saveError } = await supabase.from("mcp_connections").insert({ company_id, user_id, user_name, client_id, client_name, ...t.row });
    if (saveError) throw new Error(saveError.message);
    return t.response;
  }

  if (get("grant_type") === "refresh_token") {
    const t = newTokens();
    // Обмен одним условным запросом: старый refresh-токен перестаёт действовать вместе с выдачей нового.
    const { data, error } = await supabase
      .from("mcp_connections")
      .update(t.row)
      .eq("refresh_hash", sha256(get("refresh_token")))
      .eq("client_id", get("client_id"))
      .is("revoked_at", null)
      .select("*");
    if (error) throw new Error(error.message);
    if (!data?.length || !(await ownerOf(data[0]))) throw new OAuthError("invalid_grant", "refresh token is invalid");
    return t.response;
  }
  throw new OAuthError("unsupported_grant_type", "use authorization_code or refresh_token");
}

/** Кабинет подключения, если тот, кто его подключил, всё ещё руководитель этого кабинета. */
async function ownerOf(c: { company_id: string; user_id: string }): Promise<AuthCompany | null> {
  if (c.user_id.startsWith("platform:")) {
    if (!(await isPlatformAdmin(c.user_id.slice("platform:".length)))) return null;
  } else {
    const user = await findUser(c.user_id);
    if (!user || !user.is_active || user.role !== "owner" || user.company_id !== c.company_id) return null;
  }
  return companyInfo(c.company_id);
}

export type McpAccess = { company: AuthCompany; connectionId: string; userName: string };

/** Кто пришёл на MCP-сервер по токену из заголовка; null — нужен вход. */
export async function mcpAccess(req: Request): Promise<McpAccess | null> {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!bearer) return null;
  const supabase = createAdminClient();
  const { data: c, error } = await supabase
    .from("mcp_connections")
    .select("*")
    .eq("access_hash", sha256(bearer))
    .is("revoked_at", null)
    .gt("access_expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw new Error(error.message);
  const company = c && (await ownerOf(c));
  if (!company) return null;
  if (Date.now() - Date.parse(c.last_used_at ?? "1970-01-01") > 60_000) {
    await supabase.from("mcp_connections").update({ last_used_at: new Date().toISOString() }).eq("id", c.id);
  }
  return { company, connectionId: c.id, userName: c.user_name };
}
