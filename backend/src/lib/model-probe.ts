import { createAdminClient } from "./supabase/server";
import { buildSystemInstruction, genAI } from "./gemini";

/**
 * Временный замер (09.12.2026): сколько на самом деле отвечает Gemma 4 31B, если не обрывать
 * запрос через 30 с. Один раз из тика, результат — в логах «[probe]». Удалить после замера.
 */

const KEY = "model_probe_1";
const TIMEOUT_MS = 240_000;
const MODELS = ["gemma-4-31b-it", "gemini-3.5-flash"];

async function measure(model: string, label: string, system: string | undefined, message: string) {
  const started = Date.now();
  try {
    const m = genAI.getGenerativeModel({ model, ...(system ? { systemInstruction: system } : {}) }, { timeout: TIMEOUT_MS });
    const r = await m.generateContent({ contents: [{ role: "user", parts: [{ text: message }] }], generationConfig: { temperature: 0.6, maxOutputTokens: 600 } });
    const u = r.response.usageMetadata;
    const text = r.response.text();
    console.log(
      `[probe] ${model} · ${label}: ${((Date.now() - started) / 1000).toFixed(1)} с, токены ${u?.promptTokenCount ?? "?"} → ${u?.candidatesTokenCount ?? "?"}` +
        `${(u as any)?.thoughtsTokenCount ? ` (+${(u as any).thoughtsTokenCount} на размышления)` : ""}, ответ ${text.length} симв.: «${text.slice(0, 120).replace(/\s+/g, " ")}»`
    );
  } catch (e: any) {
    console.log(`[probe] ${model} · ${label}: ОШИБКА через ${((Date.now() - started) / 1000).toFixed(1)} с: ${String(e?.message ?? e).slice(0, 300)}`);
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

  // Все запросы сразу: по очереди не уложились бы во время функции.
  await Promise.all(
    MODELS.flatMap((model) => [
      measure(model, "короткий вопрос без промпта", undefined, "Ответь одним словом: привет"),
      ...(system ? [measure(model, "настоящий промпт бота", system, question)] : []),
    ])
  );
  console.log("[probe] готово");
}
