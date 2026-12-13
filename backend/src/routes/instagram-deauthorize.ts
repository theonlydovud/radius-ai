import { deleteAccountMedia } from "../lib/media";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createAdminClient } from "../lib/supabase/server";
import { frontendUrl } from "../lib/urls";
import { instagramAppSecrets } from "../lib/instagram";

/**
 * Колбэки из «Business login settings» приложения Meta. Meta шлёт POST с
 * полем signed_request (подпись HMAC-SHA256 секретом Instagram-приложения).
 *   /api/instagram/deauthorize   — владелец аккаунта отозвал доступ
 *   /api/instagram/data-deletion — запрос на удаление данных: удаляем токен, переписку и диалоги
 *                                  этого Instagram и возвращаем ссылку на статус и код подтверждения
 */

function parseSignedRequest(signed: string | null): { user_id?: string } | null {
  const secrets = instagramAppSecrets();
  if (!signed || !secrets.length) return null;
  const [sig, payload] = signed.split(".");
  if (!sig || !payload) return null;
  const got = sig.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const ok = secrets.some((secret) => {
    const expected = createHmac("sha256", secret).update(payload).digest("base64url");
    return got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
  });
  if (!ok) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString());
  } catch {
    return null;
  }
}

async function readSigned(req: Request) {
  const form = await req.formData().catch(() => null);
  return parseSignedRequest((form?.get("signed_request") as string | null) ?? null);
}

export async function POST(req: Request) {
  const data = await readSigned(req);
  if (!data?.user_id) return new Response("Invalid signed_request", { status: 400 });

  const isDeletion = new URL(req.url).pathname.endsWith("/data-deletion");
  const supabase = createAdminClient();

  // В обоих случаях отключаем аккаунт: токен больше недействителен.
  await supabase
    .from("accounts")
    .update({ status: "disconnected" })
    .eq("platform", "instagram")
    .eq("platform_account_id", String(data.user_id));

  if (!isDeletion) {
    console.log(`[ig] deauthorize: аккаунт ${data.user_id} отозвал доступ`);
    return Response.json({ ok: true });
  }

  // Удаляем данные этого Instagram: токен, переписку и диалоги. Заявки остаются в CRM компании,
  // но отвязываются от удалённой переписки.
  const { data: accounts } = await supabase.from("accounts").select("id").eq("platform", "instagram").eq("platform_account_id", String(data.user_id));
  let sessions = 0;
  for (const acc of accounts ?? []) {
    const { data: rows } = await supabase.from("chat_sessions").select("id").eq("account_id", acc.id);
    const ids = (rows ?? []).map((r: { id: string }) => r.id);
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      await supabase.from("leads").update({ session_id: null }).in("session_id", chunk);
      await supabase.from("messages").delete().in("session_id", chunk);
      await supabase.from("chat_sessions").delete().in("id", chunk);
    }
    await deleteAccountMedia([acc.id]);
    sessions += ids.length;
    await supabase.from("accounts").update({ access_token: "", status: "disconnected" }).eq("id", acc.id);
  }

  const code = randomBytes(6).toString("hex");
  console.log(`[ig] data deletion: аккаунт ${data.user_id}, удалено диалогов ${sessions}, код ${code}`);
  // Формат ответа, который ожидает Meta.
  return Response.json({ url: frontendUrl(`/privacy?deletion=${code}#data-deletion`), confirmation_code: code });
}
