import { createAdminClient } from "../lib/supabase/server";
import { ContentError, loadContent, sectionsOf } from "../lib/ai-content";
import { decide, listSuggestions } from "../lib/learning";
import type { RouteContext } from "../index";

/**
 * «Обучение» (только руководитель, флаг learning):
 *   GET  /api/learning          → предложения и разделы, куда их можно добавить
 *   GET  /api/learning?count=1  → { count } для счётчика в меню
 *   POST /api/learning { id, action: "approve" | "reject", fact?, section?, keep_old? }
 */
const off = (ctx: RouteContext) =>
  ctx.auth!.company.settings.flags.learning ? null : Response.json({ error: "«Обучение» сейчас отключено администрацией DexaAI.", code: "not_available" }, { status: 403 });

export async function GET(req: Request, ctx: RouteContext) {
  const closed = off(ctx);
  if (closed) return closed;
  const companyId = ctx.auth!.company.id;
  if (new URL(req.url).searchParams.get("count")) {
    const { count } = await createAdminClient().from("learning_suggestions").select("id", { count: "exact", head: true }).eq("company_id", companyId).eq("status", "pending");
    return Response.json({ data: { count: count ?? 0 } });
  }
  try {
    const suggestions = await listSuggestions(companyId);
    const sections: Record<string, string[]> = {};
    for (const id of new Set<string>(suggestions.map((s: any) => s.account_id))) sections[id] = sectionsOf(await loadContent(id));
    return Response.json({ data: { suggestions, sections } });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "Не удалось загрузить." }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: RouteContext) {
  const closed = off(ctx);
  if (closed) return closed;
  const body = await req.json().catch(() => ({}));
  if (body.action !== "approve" && body.action !== "reject") return Response.json({ error: "action: approve или reject." }, { status: 400 });
  try {
    await decide(ctx.auth!.company.id, String(body.id ?? ""), body.action === "approve", { author: ctx.auth!.name, source: "learning" }, {
      fact: typeof body.fact === "string" ? body.fact : undefined,
      section: typeof body.section === "string" ? body.section : undefined,
      keepOld: body.keep_old === true,
    });
    return Response.json({ ok: true });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "Не получилось." }, { status: e instanceof ContentError ? 400 : 500 });
  }
}
