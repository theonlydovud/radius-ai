import { createAdminClient } from "./supabase/server";
import { invalidateAccountCache } from "./gemini";

/**
 * Всё, чем управляется бот аккаунта: «Роль ИИ» (accounts.ai_prompt), а у старых аккаунтов без роли —
 * правила (system_rules) и знания (knowledge). Любое изменение идёт через changeContent: сначала
 * полное прежнее состояние сохраняется в ai_versions, потом меняются данные. Отсюда история и откат.
 */

export const MAX_PROMPT = 40_000;

export type ChangeSource = "cabinet" | "claude" | "learning" | "rollback";
export type ChangeBy = { author: string; source: ChangeSource; note?: string };
export type Rule = { id: string; rule_type: string; title: string; rule_text: string; is_active: boolean };
export type Article = { id: string; title: string; content: string };
export type Snapshot = { prompt: string; rules: Rule[]; knowledge: Article[] };

/** Ошибка, текст которой можно показать человеку (или Claude) как есть. */
export class ContentError extends Error {}

/** Текущее состояние — прямо из базы: кэш gemini.ts может отставать на 30 с. */
export async function loadContent(accountId: string): Promise<Snapshot> {
  const supabase = createAdminClient();
  const [account, rules, knowledge] = await Promise.all([
    supabase.from("accounts").select("*").eq("id", accountId).maybeSingle(),
    supabase.from("system_rules").select("id, rule_type, title, rule_text, is_active").eq("account_id", accountId).order("rule_type").order("id"),
    supabase.from("knowledge").select("id, title, content").eq("account_id", accountId).order("created_at", { ascending: true }),
  ]);
  const error = account.error ?? rules.error ?? knowledge.error;
  if (error) throw new Error(error.message);
  if (!account.data) throw new ContentError("Аккаунт не найден.");
  return { prompt: String(account.data.ai_prompt ?? "").trim(), rules: rules.data ?? [], knowledge: knowledge.data ?? [] };
}

/** Сохранить версию и выполнить изменение. Версия не сохранилась — ничего не меняем. */
export async function changeContent<T>(accountId: string, by: ChangeBy, change: (before: Snapshot) => Promise<T>): Promise<T> {
  const supabase = createAdminClient();
  const before = await loadContent(accountId);
  const { data: version, error } = await supabase
    .from("ai_versions")
    .insert({ account_id: accountId, author: by.author, source: by.source, note: by.note?.slice(0, 300) ?? null, snapshot: before })
    .select("id")
    .single();
  // Таблицы ещё нет (миграция не выполнена): из кабинета сохраняем как раньше, остальным нужна история.
  if (error && !(by.source === "cabinet" && /ai_versions/.test(error.message))) throw new Error(`История версий недоступна, изменение отменено: ${error.message}`);
  try {
    return await change(before);
  } catch (e) {
    // Ничего не изменилось — пустая версия в истории не нужна.
    if (version) await supabase.from("ai_versions").delete().eq("id", version.id);
    throw e;
  } finally {
    invalidateAccountCache(accountId);
  }
}

async function writePrompt(accountId: string, prompt: string) {
  if (prompt.length > MAX_PROMPT) throw new ContentError(`Слишком длинно: максимум ${MAX_PROMPT} символов.`);
  const { error } = await createAdminClient().from("accounts").update({ ai_prompt: prompt || null }).eq("id", accountId);
  if (error) throw new Error(error.message + (/ai_prompt/.test(error.message) ? " Выполните migration-ai-role.sql в Supabase." : ""));
}

export const cleanPrompt = (text: unknown) => String(text ?? "").replace(/\r\n/g, "\n").trim();

/** Сохранить «Роль ИИ» целиком. Пустая строка — вернуться к правилам и знаниям. */
export async function setPrompt(accountId: string, prompt: string, by: ChangeBy) {
  if (prompt.length > MAX_PROMPT) throw new ContentError(`Слишком длинно: максимум ${MAX_PROMPT} символов.`);
  // Сохранили без изменений — новая версия не нужна.
  if ((await loadContent(accountId)).prompt === prompt) return;
  await changeContent(accountId, by, () => writePrompt(accountId, prompt));
}

/** Заменить в «Роли ИИ» один точный фрагмент. Пустая замена — удалить фрагмент. */
export function replaceOnce(text: string, find: string, replacement: string) {
  const i = find ? text.indexOf(find) : -1;
  if (i < 0) throw new ContentError("Фрагмент не найден: нужна точная цитата из текущего текста.");
  if (text.indexOf(find, i + 1) >= 0) throw new ContentError("Фрагмент встречается несколько раз: возьмите цитату длиннее.");
  return text.slice(0, i) + replacement + text.slice(i + find.length);
}

// ---------------------------------------------------------------------
// Разделы: куда «Обучение» добавляет новый факт
// ---------------------------------------------------------------------

const EXTRA_SECTION = "Дополнения";
const heading = (line: string) => line.match(/^#{1,6}\s+(.+?)\s*#*$/)?.[1] ?? null;
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Разделы роли (заголовки «## …») или названия статей знаний. */
export function sectionsOf(c: Snapshot): string[] {
  const names = c.prompt ? c.prompt.split("\n").map(heading).filter((h): h is string => Boolean(h)) : c.knowledge.map((k) => k.title);
  return [...new Set(names)];
}

/** То, что бот действительно читает: роль, а без неё — включённые правила и знания. */
export function activeContent(c: Snapshot): Snapshot {
  return c.prompt ? { prompt: c.prompt, rules: [], knowledge: [] } : { ...c, rules: c.rules.filter((r) => r.is_active) };
}

/** Есть ли цитата слово в слово там, где её можно заменить. */
export function hasQuote(c: Snapshot, quote: string) {
  return c.prompt ? c.prompt.includes(quote) : c.knowledge.some((k) => k.content.includes(quote)) || c.rules.some((r) => r.rule_text.includes(quote));
}

/** Вписать строку в конец раздела роли; раздела нет — в «Дополнения» в конце текста. */
export function insertIntoSection(prompt: string, section: string | null, line: string) {
  const lines = prompt.split("\n");
  const find = (name: string) => lines.findIndex((l) => same(heading(l) ?? "", name));
  let start = section ? find(section) : -1;
  if (start < 0) start = find(EXTRA_SECTION);
  if (start < 0) return `${prompt.trimEnd()}\n\n## ${EXTRA_SECTION}\n- ${line}`.trim();
  let end = lines.findIndex((l, i) => i > start && heading(l) !== null);
  if (end < 0) end = lines.length;
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, `- ${line}`);
  return lines.join("\n");
}

/**
 * Добавить подтверждённый факт туда, откуда бот действительно читает: в роль, если она заполнена,
 * иначе в знания. Если факт противоречит цитате, он её заменяет, чтобы у бота не осталось двух ответов.
 */
export async function applyFact(accountId: string, f: { fact: string; section: string | null; replaces: string | null }, by: ChangeBy) {
  await changeContent(accountId, by, async (c) => {
    const supabase = createAdminClient();
    if (c.prompt) {
      return writePrompt(accountId, f.replaces ? replaceOnce(c.prompt, f.replaces, f.fact) : insertIntoSection(c.prompt, f.section, f.fact));
    }
    let result: { error: { message: string } | null };
    if (f.replaces) {
      const article = c.knowledge.find((k) => k.content.includes(f.replaces!));
      const rule = article ? null : c.rules.find((r) => r.rule_text.includes(f.replaces!));
      if (article) result = await supabase.from("knowledge").update({ content: replaceOnce(article.content, f.replaces, f.fact) }).eq("id", article.id);
      else if (rule) result = await supabase.from("system_rules").update({ rule_text: replaceOnce(rule.rule_text, f.replaces, f.fact) }).eq("id", rule.id);
      else throw new ContentError("Текст, которому противоречит ответ, уже изменился. Проверьте знания и добавьте факт без замены.");
    } else {
      const article = c.knowledge.find((k) => f.section && same(k.title, f.section));
      result = article
        ? await supabase.from("knowledge").update({ content: `${article.content.trimEnd()}\n${f.fact}` }).eq("id", article.id)
        : await supabase.from("knowledge").insert({ account_id: accountId, title: f.section || EXTRA_SECTION, content: f.fact });
    }
    if (result.error) throw new Error(result.error.message);
  });
}

// ---------------------------------------------------------------------
// История версий
// ---------------------------------------------------------------------

/** Состояние одним текстом — для сравнения версий. */
export function contentText(c: Snapshot) {
  const out: string[] = [];
  if (c.prompt) out.push("=== Роль ИИ ===", c.prompt);
  if (c.rules.length) out.push("=== Правила ===", ...c.rules.map((r) => `[${r.rule_type}] ${r.title}${r.is_active ? "" : " (выключено)"}: ${r.rule_text}`));
  if (c.knowledge.length) out.push("=== Знания ===", ...c.knowledge.map((k) => `# ${k.title}\n${k.content}`));
  return out.join("\n");
}

export async function listVersions(accountId: string) {
  const { data, error } = await createAdminClient()
    .from("ai_versions")
    .select("id, created_at, author, source, note")
    .eq("account_id", accountId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw new Error(/ai_versions/.test(error.message) ? "Выполните migration-human-media-mcp.sql в Supabase." : error.message);
  return data ?? [];
}

export async function findVersion(id: string): Promise<{ id: string; account_id: string; created_at: string; snapshot: Snapshot } | null> {
  const { data } = await createAdminClient().from("ai_versions").select("id, account_id, created_at, snapshot").eq("id", id).maybeSingle();
  return data ?? null;
}

/** Что изменилось: состояние до изменения и сразу после него (следующая версия или текущее). */
export async function versionDiff(v: NonNullable<Awaited<ReturnType<typeof findVersion>>>) {
  const { data: next } = await createAdminClient()
    .from("ai_versions")
    .select("snapshot")
    .eq("account_id", v.account_id)
    .gt("created_at", v.created_at)
    .order("created_at", { ascending: true })
    .limit(1);
  return { before: contentText(v.snapshot), after: contentText((next?.[0]?.snapshot as Snapshot) ?? (await loadContent(v.account_id))) };
}

/** Вернуть всё, как было до изменения v. Текущее состояние тоже сохраняется версией: откат можно отменить. */
export async function rollback(v: NonNullable<Awaited<ReturnType<typeof findVersion>>>, author: string) {
  const when = new Date(v.created_at).toLocaleString("ru-RU", { timeZone: "Asia/Tashkent", dateStyle: "short", timeStyle: "short" });
  await changeContent(v.account_id, { author, source: "rollback", note: `Откат к состоянию до ${when}` }, async (now) => {
    const supabase = createAdminClient();
    const restore = async (table: "system_rules" | "knowledge", current: { id: string }[], target: { id: string }[]) => {
      // Сначала возвращаем, потом удаляем лишнее: сбой посередине ничего не потеряет.
      if (target.length) {
        const { error } = await supabase.from(table).upsert(target.map((row) => ({ ...row, account_id: v.account_id })));
        if (error) throw new Error(error.message);
      }
      const keep = new Set(target.map((x) => x.id));
      for (const row of current.filter((x) => !keep.has(x.id))) {
        const { error } = await supabase.from(table).delete().eq("id", row.id);
        if (error) throw new Error(error.message);
      }
    };
    await restore("system_rules", now.rules, v.snapshot.rules);
    await restore("knowledge", now.knowledge, v.snapshot.knowledge);
    await writePrompt(v.account_id, v.snapshot.prompt);
  });
}
