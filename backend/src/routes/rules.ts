import { createAdminClient } from "../lib/supabase/server";
import { changeContent } from "../lib/ai-content";
import { accountOfRow, ownsAccount } from "../lib/tenant";
import type { RouteContext } from "../index";

const by = (ctx: RouteContext, note: string) => ({ author: ctx.auth!.name, source: "cabinet" as const, note });
const notFound = () => Response.json({ error: "Аккаунт не найден." }, { status: 404 });

export async function GET(req: Request, ctx: RouteContext) {
  const supabase = createAdminClient();
  const accountId = new URL(req.url).searchParams.get("bot_id");
  if (!accountId) return Response.json({ error: "bot_id обязателен." }, { status: 400 });
  if (!(await ownsAccount(ctx.auth!.company.id, accountId))) return notFound();

  const { data, error } = await supabase
    .from("system_rules")
    .select("id, account_id, rule_type, title, rule_text, is_active")
    .eq("account_id", accountId)
    .order("rule_type", { ascending: true });

  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data });
}

export async function POST(req: Request, ctx: RouteContext) {
  const supabase = createAdminClient();
  const body = await req.json();
  if (body.account_id && !(await ownsAccount(ctx.auth!.company.id, body.account_id))) return notFound();

  if (!body.title || !body.rule_text || !body.rule_type || !body.account_id) {
    return Response.json(
      { error: "Поля title, rule_text, rule_type и account_id обязательны." },
      { status: 400 }
    );
  }

  const { data, error } = await changeContent(body.account_id, by(ctx, "Добавлено: " + body.title), async () =>
    supabase
      .from("system_rules")
      .insert({
      title: body.title,
      rule_text: body.rule_text,
      rule_type: body.rule_type,
      is_active: body.is_active ?? true,
      account_id: body.account_id,
    })
      .select()
      .single()
  );

  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data });
}

export async function PATCH(req: Request, ctx: RouteContext) {
  const supabase = createAdminClient();
  const body = await req.json();

  if (!body.id) return Response.json({ error: "id обязателен." }, { status: 400 });
  const accountId = await accountOfRow(ctx.auth!.company.id, "system_rules", body.id);
  if (!accountId) return notFound();

  const { data, error } = await changeContent(accountId, by(ctx, "Изменено: " + (body.title ?? "правило")), async () =>
    supabase
      .from("system_rules")
      .update({
      ...(body.title !== undefined && { title: body.title }),
      ...(body.rule_text !== undefined && { rule_text: body.rule_text }),
      ...(body.is_active !== undefined && { is_active: body.is_active }),
    })
      .eq("id", body.id)
      .select()
      .single()
  );

  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data });
}

export async function DELETE(req: Request, ctx: RouteContext) {
  const supabase = createAdminClient();
  const { searchParams } = new URL(req.url);
  const id = searchParams.get("id");
  if (!id) return Response.json({ error: "id обязателен." }, { status: 400 });

  const accountId = await accountOfRow(ctx.auth!.company.id, "system_rules", id);
  if (!accountId) return notFound();

  const { error } = await changeContent(accountId, by(ctx, "Удалено: правило"), async () => supabase.from("system_rules").delete().eq("id", id));
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ ok: true });
}
