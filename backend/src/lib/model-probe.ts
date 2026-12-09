import { createAdminClient } from "./supabase/server";
import { buildSystemInstruction, genAI } from "./gemini";

/**
 * Временный замер (09.12.2026): как выключить «размышления» у gemini-3.5-flash и насколько
 * быстрее станет ответ бота. Один раз из тика, результат — в логах «[probe]». Удалить после замера.
 */

const KEY = "model_probe_3";
const TIMEOUT_MS = 120_000;
const MODEL = "gemini-3.5-flash";
const VARIANTS: [string, Record<string, unknown> | undefined][] = [
  ["как сейчас", undefined],
  ["thinkingLevel=minimal", { thinkingLevel: "minimal" }],
];

/** Google перегружен (503) — до 4 попыток с паузой 10 с: иначе замер ничего не покажет. */
async function measure(label: string, thinking: Record<string, unknown> | undefined, system: string | undefined, message: string) {
  for (let i = 1; i <= 4; i++) {
    if (!(await measureOnce(`${label} (попытка ${i})`, thinking, system, message))) return;
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

/** true — Google ответил 503, стоит повторить. */
async function measureOnce(label: string, thinking: Record<string, unknown> | undefined, system: string | undefined, message: string) {
  const started = Date.now();
  try {
    const m = genAI.getGenerativeModel({ model: MODEL, ...(system ? { systemInstruction: system } : {}) }, { timeout: TIMEOUT_MS });
    const generationConfig: any = { temperature: 0.6, maxOutputTokens: 600, ...(thinking ? { thinkingConfig: thinking } : {}) };
    const r = await m.generateContent({ contents: [{ role: "user", parts: [{ text: message }] }], generationConfig });
    const u: any = r.response.usageMetadata;
    const text = r.response.text();
    console.log(
      `[probe] ${MODEL} · ${label}: ${((Date.now() - started) / 1000).toFixed(1)} с, токены ${u?.promptTokenCount ?? "?"} → ${u?.candidatesTokenCount ?? "?"}` +
        ` (+${u?.thoughtsTokenCount ?? 0} на размышления), ответ ${text.length} симв.: «${text.slice(0, 120).replace(/\s+/g, " ")}»`
    );
    return false;
  } catch (e: any) {
    console.log(`[probe] ${MODEL} · ${label}: ОШИБКА через ${((Date.now() - started) / 1000).toFixed(1)} с: ${String(e?.message ?? e).slice(0, 300)}`);
    return /503|high demand/i.test(String(e?.message ?? ""));
  }
}

export async function runModelProbe() {
  const supabase = createAdminClient();
  const { data: done } = await supabase.from("app_settings").select("key").eq("key", KEY).maybeSingle();
  if (done) return;
  await supabase.from("app_settings").upsert({ key: KEY, value: { started_at: new Date().toISOString() }, updated_at: new Date().toISOString() });

  // Настоящий промпт бота — у подключённого аккаунта, где больше всего диалогов.
  const { data: accounts } = await supabase.from("accounts").select("id, account_name").eq("status", "connected");
  let account: { id: string; account_name: string } | null = null;
  let most = -1;
  for (const a of accounts ?? []) {
    const { count } = await supabase.from("chat_sessions").select("id", { count: "exact", head: true }).eq("account_id", a.id);
    if ((count ?? 0) > most) [account, most] = [a, count ?? 0];
  }
  const question = "Assalomu alaykum, narxi qancha?";
  const system = account ? await buildSystemInstruction(question, account.id).catch(() => undefined) : undefined;
  console.log(`[probe] старт: промпт бота ${account?.account_name ?? "—"}, ${system?.length ?? 0} симв.`);

  await Promise.all(VARIANTS.map(([label, thinking]) => measure(label, thinking, system, question)));
  console.log("[probe] готово");
}
