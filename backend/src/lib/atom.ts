import { createAdminClient } from "./supabase/server";
import { background, sleep } from "./background";
import { frontendUrl } from "./urls";

/**
 * Заявки Radius Logistics → их внутренняя система ATOM (связь односторонняя).
 * ATOM находит заявку по id: повторная отправка не создаёт дубль, а обновляет её; пустые поля
 * не отправляем, чтобы они не затёрли сохранённое в ATOM. При «Продано» ATOM создаёт сделку и
 * возвращает deal_code — он сохраняется в collected_data.atom_deal_code и виден в карточке заявки.
 *
 * Вместе с заявкой уходят ссылка на неё в Dexa (url) и вся переписка (messages); заявка
 * отправляется заново при каждом новом сообщении в чате (queueAtomForSession).
 *
 * Только компании из ATOM_COMPANY_LOGINS (по умолчанию radius_logistics): заявки других компаний
 * в ATOM уходить не должны. Без ATOM_DEXA_KEY отправка выключена.
 * Отправка — в фоне: интерфейс её не ждёт, ошибка ATOM пишется в лог и Dexa не роняет.
 */

const URL_ = process.env.ATOM_URL?.trim() || "https://mdgdnvcbgfncmyyqbmet.supabase.co/rest/v1/rpc/dexa_lead";
// Публичный (publishable) ключ проекта ATOM; доступ даёт только секрет p_key = ATOM_DEXA_KEY.
export const ATOM_APIKEY = process.env.ATOM_APIKEY?.trim() || "sb_publishable_KNH_K9prB6U2oZLeENyMrw_8KTeoKl5";
const APIKEY = ATOM_APIKEY;
const RETRIES = 3;
const RETRY_PAUSE_MS = [2_000, 4_000, 8_000];

const STATUS: Record<string, string> = { new: "new", in_progress: "in_work", offered: "quoted", sold: "sold", not_sold: "lost" };

const REASON: Record<string, string> = {
  too_expensive: "Дорого",
  no_response: "Не отвечает",
  just_asking: "Просто узнавал, заказа нет",
  nothing_to_offer: "Не наше направление или груз",
  bad_timing: "Не устроил срок",
  chose_other: "Выбрал другого",
  out_of_stock: "Нет в наличии",
  changed_mind: "Передумал",
  inconvenient_time: "Не подходит время",
  no_show: "Не пришёл",
  cancelled: "Отменил",
  other: "Другое",
  closed_themselves: "Сами закрыли",
  not_relevant: "Неактуальная заявка",
  duplicate_spam: "Дубль/спам",
};

const LEAD_SELECT =
  "id, company_id, kind, status, client_name, client_phone, collected_data, created_at, deal_type, deal_price, " +
  "lost_reason, lost_comment, taken_by, session_id, managers(name), chat_sessions(accounts(platform))";
const MAX_MESSAGES = 1000;
const FROM: Record<string, string> = { user: "client", ai: "bot", manager: "manager" };

export type AtomResult = { ok: boolean; lead_id?: string; status?: string; deal_code?: string; error?: string; [k: string]: unknown };

const key = () => process.env.ATOM_DEXA_KEY?.trim() || "";
const logins = () => (process.env.ATOM_COMPANY_LOGINS ?? "radius_logistics").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

/** Компании, чьи заявки уходят в ATOM: id → поддомен (для ссылки на заявку), кэш на 5 минут. */
let companies: { ids: Map<string, string | null>; at: number } | null = null;
async function atomCompanies() {
  if (companies && Date.now() - companies.at < 300_000) return companies.ids;
  const { data, error } = await createAdminClient().from("companies").select("id, subdomain").in("login", logins());
  if (error) throw new Error(error.message);
  companies = { ids: new Map((data ?? []).map((c: any) => [String(c.id), c.subdomain ? String(c.subdomain) : null])), at: Date.now() };
  return companies.ids;
}

/** Ссылка на заявку в панели компании: radius.dexa.uz/leads?lead=… (без поддомена — dexa.uz). */
export function leadUrl(leadId: string, subdomain?: string | null) {
  const url = new URL(frontendUrl(`/leads?lead=${encodeURIComponent(leadId)}`));
  if (subdomain && !url.hostname.startsWith(`${subdomain}.`) && url.hostname !== "localhost") url.hostname = `${subdomain}.${url.hostname}`;
  return url.toString();
}

type AtomMessage = { from: string; name?: string; text: string; at: string; file_url?: string };

const MEDIA_BUCKET = "chat-media";
/** Ссылки на файлы живут 30 дней — столько же файл хранится (cleanupMedia); при новом сообщении ссылка обновляется. */
const FILE_URL_TTL_S = 30 * 86_400;

/** Время по Ташкенту (UTC+5, без перехода на летнее): 2026-12-10T14:05:00+05:00. */
export function tashkentTime(value: string) {
  const ms = Date.parse(value);
  return new Date(ms + 5 * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "+05:00");
}

/**
 * Переписка чата заявки по порядку (последние MAX_MESSAGES): от кого, имя, текст, время и ссылка
 * на файл. Файл без текста — text пустой и file_url; если ссылки нет — «[вложение]».
 * Несколько файлов в одном сообщении — отдельными элементами с тем же временем.
 */
async function chatMessages(sessionId: string | null | undefined, clientName?: string | null): Promise<AtomMessage[]> {
  if (!sessionId) return [];
  const supabase = createAdminClient();
  const { data, error } = await supabase.from("messages").select("*").eq("session_id", sessionId).order("created_at", { ascending: false }).limit(MAX_MESSAGES);
  if (error) throw new Error(error.message);
  const rows = (data ?? []).reverse();

  const paths = rows.flatMap((m: any) => (Array.isArray(m.media) ? m.media : [])).flatMap((x: any) => (x?.path ? [String(x.path)] : []));
  const urls = new Map<string, string>();
  if (paths.length) {
    const { data: signed } = await supabase.storage.from(MEDIA_BUCKET).createSignedUrls(paths, FILE_URL_TTL_S);
    for (const d of (signed ?? []) as any[]) if (d?.signedUrl && !d.error && /^https:/i.test(d.signedUrl)) urls.set(d.path, d.signedUrl);
  }

  const out: AtomMessage[] = [];
  for (const m of rows as any[]) {
    const from = FROM[m.sender] ?? "client";
    const name = from === "client" ? text(clientName) : from === "manager" ? text(m.author) : undefined;
    const base = { from, ...(name ? { name } : {}), at: tashkentTime(m.created_at) };
    const files = (Array.isArray(m.media) ? m.media : []).map((x: any) => (x?.path ? urls.get(String(x.path)) : undefined)).filter(Boolean) as string[];
    const body = text(m.text) ?? "";
    if (!files.length) {
      const t = body || (Array.isArray(m.media) && m.media.length ? "[вложение]" : "");
      if (t) out.push({ ...base, text: t });
      continue;
    }
    files.forEach((url, i) => out.push({ ...base, text: i === 0 ? body : "", file_url: url }));
  }
  return out;
}

const text = (v: unknown) => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s || undefined;
};

/** Вид транспорта из типа сделки: море / авто / ж/д / авиа; незнакомый — как есть. */
function mode(type: unknown) {
  const t = text(type);
  if (!t) return undefined;
  const l = t.toLowerCase();
  if (/мор|sea|ocean|контейнер|фрахт/.test(l)) return "море";
  if (/ж\.?\s*\/?\s*д|rail|вагон|поезд|temir/.test(l)) return "ж/д";
  if (/ави|air|самол/.test(l)) return "авиа";
  if (/авто|фур|truck|auto|машин|ftl|ltl/.test(l)) return "авто";
  return t;
}

function reason(code: unknown, comment: unknown) {
  const c = text(code);
  const label = c ? (c.startsWith("custom:") ? c.slice("custom:".length) : (REASON[c] ?? c)) : undefined;
  return [label, text(comment)].filter(Boolean).join(": ") || undefined;
}

/** Заявка Dexa → p_lead для ATOM. Пустые поля выкидываются. */
export function atomPayload(lead: any, extra: { url?: string; messages?: AtomMessage[] } = {}) {
  const d = lead.collected_data ?? {};
  const platform = lead.chat_sessions?.accounts?.platform;
  const price = lead.deal_price === null || lead.deal_price === undefined || lead.deal_price === "" ? NaN : Number(lead.deal_price);
  const p: Record<string, unknown> = {
    id: String(lead.id),
    client_name: text(lead.client_name),
    phone: text(lead.client_phone),
    origin: text(d.origin_city),
    destination: text(d.destination_city),
    cargo: text(d.cargo_type) ?? text(d.request),
    weight: text(d.weight),
    mode: mode(lead.deal_type),
    comment: [text(d.request) && text(d.cargo_type) ? text(d.request) : undefined, text(d.note)].filter(Boolean).join("\n") || undefined,
    channel: platform === "telegram" ? "Telegram" : platform ? "Instagram" : "DexaAI",
    responsible: text(lead.managers?.name) ?? text(lead.taken_by),
    status: STATUS[lead.status] ?? undefined,
    rate: Number.isFinite(price) && price > 0 ? price : undefined,
    close_reason: lead.status === "not_sold" ? reason(lead.lost_reason, lead.lost_comment) : undefined,
    created_at: text(lead.created_at) ? new Date(lead.created_at).toISOString() : undefined,
    url: text(extra.url),
    messages: extra.messages?.length ? extra.messages : undefined,
  };
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
}

/**
 * Отправить заявку в ATOM. Сеть упала или ATOM ответил 5xx/429 — ещё 3 попытки с паузой;
 * ошибка в данных (4xx) не повторяется. Никогда не бросает: результат или { ok: false, error }.
 */
export async function sendLeadToAtom(lead: any, extra: Parameters<typeof atomPayload>[1] = {}): Promise<AtomResult> {
  const secret = key();
  if (!secret) return { ok: false, error: "ATOM_DEXA_KEY не задан" };
  const body = JSON.stringify({ p_key: secret, p_lead: atomPayload(lead, extra) });
  let last = "";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt) await sleep(RETRY_PAUSE_MS[attempt - 1] ?? 8_000);
    try {
      const res = await fetch(URL_, {
        method: "POST",
        headers: { apikey: APIKEY, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      const raw = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(raw);
      } catch {}
      if (res.ok && data?.ok === true) return data;
      last = `HTTP ${res.status}: ${raw.slice(0, 300)}`;
      if (res.status < 500 && res.status !== 429) break;
    } catch (e: any) {
      last = e?.message ?? String(e);
    }
  }
  console.error(`[atom] заявка ${String(lead.id).slice(0, 8)} не отправлена: ${last}`);
  return { ok: false, error: last };
}

/** Свежая заявка из базы → ATOM; deal_code сохраняется в заявке. Чужие компании и партнёры пропускаются. */
export async function syncLeadToAtom(leadId: string): Promise<AtomResult | null> {
  if (!key() || !leadId) return null;
  const supabase = createAdminClient();
  const { data: lead, error } = await supabase.from("leads").select(LEAD_SELECT).eq("id", leadId).maybeSingle();
  if (error) throw new Error(error.message);
  const allowed = await atomCompanies();
  if (!lead || (lead.kind ?? "client") !== "client" || !allowed.has(String(lead.company_id))) return null;

  const result = await sendLeadToAtom(lead, {
    url: leadUrl(String(lead.id), allowed.get(String(lead.company_id))),
    messages: await chatMessages(lead.session_id, lead.client_name),
  });
  if (result.ok) console.log(`[atom] заявка ${leadId.slice(0, 8)} → ${result.status ?? "ok"}${result.deal_code ? `, сделка ${result.deal_code}` : ""}`);
  const code = text(result.deal_code);
  if (code && lead.collected_data?.atom_deal_code !== code) {
    // collected_data перечитываем: пока шёл запрос, в заявку могли добавить файлы.
    const { data: fresh } = await supabase.from("leads").select("collected_data").eq("id", leadId).maybeSingle();
    await supabase.from("leads").update({ collected_data: { ...(fresh?.collected_data ?? {}), atom_deal_code: code } }).eq("id", leadId);
  }
  return result;
}

/**
 * То же в фоне: вызывающий не ждёт ATOM. Если по заявке уже идёт отправка, ещё одну не начинаем
 * параллельно, а повторяем после неё со свежими данными: так ATOM не получит старую переписку
 * позже новой (на одном инстансе).
 */
const inflight = new Map<string, boolean>();
export function queueAtom(leadId: string | null | undefined) {
  if (!leadId || !key()) return;
  if (inflight.has(leadId)) {
    inflight.set(leadId, true);
    return;
  }
  inflight.set(leadId, false);
  const run = async () => {
    try {
      do {
        inflight.set(leadId, false);
        await syncLeadToAtom(leadId);
      } while (inflight.get(leadId));
    } finally {
      inflight.delete(leadId);
    }
  };
  void background(run(), "atom");
}

/** Новое сообщение в чате → последняя заявка этого чата заново уходит в ATOM с полной перепиской. */
export function queueAtomForSession(sessionId: string | null | undefined) {
  if (!sessionId || !key()) return;
  const find = async () => {
    const ids = [...(await atomCompanies()).keys()];
    if (!ids.length) return;
    const { data, error } = await createAdminClient()
      .from("leads")
      .select("id")
      .eq("session_id", sessionId)
      .or("kind.is.null,kind.eq.client")
      .in("company_id", ids)
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(error.message);
    if (data?.[0]?.id) queueAtom(String(data[0].id));
  };
  void background(find(), "atom");
}

// v2 (2026-12-10): ещё раз выгрузить открытые заявки — уже со ссылкой и перепиской.
const BACKFILL_KEY = "atom_backfill_v2";

/**
 * Разовая выгрузка открытых заявок (новые, в работе, со ставкой) — из тика, один раз после
 * появления ATOM_DEXA_KEY. force — выгрузить ещё раз (повтор безопасен: ATOM обновляет по id).
 */
export async function backfillAtom(force = false) {
  if (!key()) return { skipped: "нет ATOM_DEXA_KEY" };
  const supabase = createAdminClient();
  if (!force) {
    const { data } = await supabase.from("app_settings").select("value").eq("key", BACKFILL_KEY).maybeSingle();
    if (data) return { skipped: "уже выгружено" };
  }
  // Отметка до выгрузки: следующий тик через минуту не начнёт её второй раз.
  await supabase.from("app_settings").upsert({ key: BACKFILL_KEY, value: { started_at: new Date().toISOString() }, updated_at: new Date().toISOString() });

  const ids = [...(await atomCompanies()).keys()];
  if (!ids.length) return { skipped: "компаний для ATOM не найдено" };
  const { data: leads, error } = await supabase
    .from("leads")
    .select("id")
    .in("company_id", ids)
    .eq("kind", "client")
    .in("status", ["new", "in_progress", "offered"])
    .order("created_at", { ascending: true })
    .limit(1000);
  if (error) throw new Error(error.message);

  let sent = 0;
  let failed = 0;
  const queue = (leads ?? []).map((l: any) => String(l.id));
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        const r = await syncLeadToAtom(id).catch((e: any) => ({ ok: false, error: e?.message }));
        if (r?.ok) sent++;
        else failed++;
      }
    })
  );
  const summary = { total: leads?.length ?? 0, sent, failed, finished_at: new Date().toISOString() };
  await supabase.from("app_settings").upsert({ key: BACKFILL_KEY, value: summary, updated_at: new Date().toISOString() });
  console.log(`[atom] выгрузка открытых заявок: ${sent} из ${summary.total}${failed ? `, ошибок ${failed}` : ""}`);
  return summary;
}
