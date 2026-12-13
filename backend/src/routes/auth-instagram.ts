import { instagramAuthUrl, signState, unifiedAuthUrl, unifiedLoginReady } from "../lib/instagram";
import { frontendUrl } from "../lib/urls";
import type { RouteContext } from "../index";

/**
 * Старт входа через Instagram. Дашборд открывает
 * /api/auth/instagram?knowledge_source_id=<агент> — выбранный агент и компания едут в подписанном state.
 * Новое приложение Meta (Unified Login): для проверки — ?app=new, для всех — META_LOGIN=unified.
 */
export async function GET(req: Request, ctx: RouteContext) {
  const query = new URL(req.url).searchParams;
  const sourceId = query.get("knowledge_source_id") || null;
  if (query.get("app") === "new" || process.env.META_LOGIN?.trim() === "unified") {
    if (!unifiedLoginReady()) {
      return Response.redirect(frontendUrl("/accounts?ig_error=" + encodeURIComponent("На backend не заданы META_APP_ID / META_APP_SECRET / META_CONFIG_ID.")));
    }
    return Response.redirect(unifiedAuthUrl(signState({ s: sourceId, c: ctx.auth!.company.id, u: 1 })));
  }
  if (!process.env.INSTAGRAM_APP_ID || !process.env.INSTAGRAM_APP_SECRET) {
    return Response.redirect(frontendUrl("/accounts?ig_error=" + encodeURIComponent("На backend не заданы INSTAGRAM_APP_ID / INSTAGRAM_APP_SECRET.")));
  }
  return Response.redirect(instagramAuthUrl(signState({ s: sourceId, c: ctx.auth!.company.id })));
}
