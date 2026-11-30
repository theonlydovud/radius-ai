import { findVersion, listVersions, rollback, versionDiff } from "../lib/ai-content";
import { ownsAccount } from "../lib/tenant";
import type { RouteContext } from "../index";

/**
 * История «Роли ИИ», правил и знаний (только руководитель):
 *   GET  /api/ai-versions?bot_id=… → список: когда, кто, откуда
 *   GET  /api/ai-versions?id=…     → { before, after } — что изменилось
 *   POST /api/ai-versions { id }   → вернуть всё, как было до этого изменения
 */
const notFound = () => Response.json({ error: "Версия не найдена." }, { status: 404 });

async function own(ctx: RouteContext, id: unknown) {
  const v = typeof id === "string" && id ? await findVersion(id) : null;
  return v && (await ownsAccount(ctx.auth!.company.id, v.account_id)) ? v : null;
}

export async function GET(req: Request, ctx: RouteContext) {
  const q = new URL(req.url).searchParams;
  try {
    if (q.get("id")) {
      const v = await own(ctx, q.get("id"));
      return v ? Response.json({ data: await versionDiff(v) }) : notFound();
    }
    const accountId = q.get("bot_id") ?? "";
    if (!(await ownsAccount(ctx.auth!.company.id, accountId))) return Response.json({ error: "Аккаунт не найден." }, { status: 404 });
    return Response.json({ data: await listVersions(accountId) });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "Не удалось загрузить." }, { status: 500 });
  }
}

export async function POST(req: Request, ctx: RouteContext) {
  const body = await req.json().catch(() => ({}));
  const v = await own(ctx, body.id);
  if (!v) return notFound();
  try {
    await rollback(v, ctx.auth!.name);
    return Response.json({ ok: true });
  } catch (e: any) {
    return Response.json({ error: e?.message ?? "Не удалось откатить." }, { status: 500 });
  }
}
