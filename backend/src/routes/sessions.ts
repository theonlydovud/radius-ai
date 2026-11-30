import { createAdminClient } from "../lib/supabase/server";
import { companyAccountIds } from "../lib/tenant";
import type { RouteContext } from "../index";

/**
 * История чатов компании: сначала те, где последнее сообщение новее.
 *   ?account=<id>         — только диалоги этого Instagram-аккаунта;
 *   ?since=<updated_at>   — только изменившиеся с этого момента (страница спрашивает каждые несколько
 *                           секунд). Берём с запасом 5 с: транзакции завершаются не по порядку.
 */
const OVERLAP_MS = 5000;

export async function GET(req: Request, ctx: RouteContext) {
  const supabase = createAdminClient();
  const accountIds = await companyAccountIds(ctx.auth!.company.id);
  const params = new URL(req.url).searchParams;
  const account = params.get("account");
  const since = Date.parse(params.get("since") ?? "");
  const now = new Date().toISOString();
  const scope = account ? accountIds.filter((id) => id === account) : accountIds;
  if (scope.length === 0) return Response.json({ data: [], now });

  const list = () => supabase.from("chat_sessions").select("*, accounts(platform, account_name)").in("account_id", scope);
  let { data, error } = await (since ? list().gte("updated_at", new Date(since - OVERLAP_MS).toISOString()) : list()).order("last_message_at", { ascending: false });
  // До миграции: порядок по началу диалога, без обновления на лету.
  if (error && /last_message_at|updated_at/.test(error.message)) {
    ({ data, error } = since ? { data: [], error: null } : await list().order("created_at", { ascending: false }));
  }

  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data, now });
}
