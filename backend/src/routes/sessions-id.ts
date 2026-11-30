import { createAdminClient } from "../lib/supabase/server";
import { ownsSession } from "../lib/tenant";
import { resumed, takenOver } from "../lib/pause";
import type { RouteContext } from "../index";

export async function PATCH(req: Request, { params, auth }: RouteContext) {
  const supabase = createAdminClient();
  const body = await req.json();

  if (!body.status) {
    return Response.json({ error: "status обязателен." }, { status: 400 });
  }
  if (!(await ownsSession(auth!.company.id, params.id))) {
    return Response.json({ error: "Диалог не найден." }, { status: 404 });
  }

  const pause = body.status === "manager_takeover" ? takenOver(auth!.name) : { ...resumed(), status: body.status };
  const update = (patch: object) => supabase.from("chat_sessions").update(patch).eq("id", params.id).select().single();
  let { data, error } = await update(pause);
  if (error && /pause|resume/.test(error.message)) ({ data, error } = await update({ status: body.status })); // до миграции

  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ data });
}
