import { createAdminClient } from "./supabase/server";
import { aiSilent } from "./pause";

/**
 * Сколько людей написали за период: чаты, где есть хотя бы одно сообщение клиента в этом периоде.
 * Для ИИ-ассистента и подключения Claude (routes/mcp.ts, chat_stats).
 */
export async function chatStats(companyId: string, accountIds: string[], from: string, to: string) {
  const supabase = createAdminClient();
  if (!accountIds.length) return { clients_wrote: 0, note: "No Instagram account is connected yet." };
  const sessions: any[] = [];
  for (let offset = 0; offset < 20_000; offset += 1000) {
    const { data, error } = await supabase
      .from("chat_sessions")
      .select("id, created_at, status, pause_until, messages!inner(id)")
      .in("account_id", accountIds)
      .eq("messages.sender", "user")
      .gte("messages.created_at", from)
      .lte("messages.created_at", to)
      .order("id")
      .range(offset, offset + 999);
    if (error) throw new Error(error.message);
    sessions.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  const withLead = new Set<string>();
  for (let i = 0; i < sessions.length; i += 100) {
    const { data } = await supabase.from("leads").select("session_id").eq("company_id", companyId).in("session_id", sessions.slice(i, i + 100).map((x) => x.id));
    for (const l of data ?? []) withLead.add(l.session_id);
  }
  const [a, b] = [Date.parse(from), Date.parse(to)];
  return {
    period: { from, to },
    clients_wrote: sessions.length,
    new_clients: sessions.filter((x) => Date.parse(x.created_at) >= a && Date.parse(x.created_at) <= b).length,
    client_messages: sessions.reduce((n, x) => n + (x.messages?.length ?? 0), 0),
    with_lead: withLead.size,
    ai_silent_now: sessions.filter((x) => aiSilent(x)).length,
  };
}
