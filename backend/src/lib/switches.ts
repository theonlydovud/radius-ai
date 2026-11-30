import { createAdminClient } from "./supabase/server";
import { FLAGS } from "./company-settings";
import { FEATURE_LABEL, FEATURES, type Feature } from "./plans";

/**
 * Выключатели функций в панели владельца платформы (/platform). Всё включено у всех компаний, пока
 * владелец не выключит сам:
 *   у всех сразу — app_settings.disabled_features = { off: ["media", …] };
 *   у одной компании — companies.settings.flags = { media: false }.
 * Выключено хотя бы в одном месте — функция не работает. Функции тарифа (FEATURES) выключатель
 * только закрывает: открыть то, чего нет в тарифе, он не может.
 */
export const SWITCHES = [...FLAGS, ...FEATURES] as const;
export type Switch = (typeof SWITCHES)[number];
export const isSwitch = (v: unknown): v is Switch => (SWITCHES as readonly unknown[]).includes(v);

const KEY = "disabled_features";
// На Vercel копий функции несколько, и сброс кэша доходит только до одной, поэтому там он короткий.
const CACHE_MS = process.env.VERCEL ? 3_000 : 30_000;
let cache: { at: number; off: Switch[] } | null = null;

async function readGlobal(): Promise<Switch[]> {
  const { data, error } = await createAdminClient().from("app_settings").select("value").eq("key", KEY).maybeSingle();
  if (error) throw new Error(error.message);
  const off = (data?.value as { off?: unknown } | null)?.off;
  return Array.isArray(off) ? off.filter(isSwitch) : [];
}

/** Выключено у всех. База не ответила — берём последнее известное: сбой не должен включать выключенное. */
export async function globalOff(): Promise<Switch[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.off;
  try {
    cache = { at: Date.now(), off: await readGlobal() };
  } catch (e: any) {
    console.error(`[switches] ${e?.message ?? e}`);
  }
  return cache?.off ?? [];
}

export async function setGlobalSwitch(key: Switch, on: boolean) {
  // Прямо из базы: по старому кэшу можно включить обратно то, что выключили секунду назад.
  const off = (await readGlobal()).filter((k) => k !== key);
  if (!on) off.push(key);
  const { error } = await createAdminClient().from("app_settings").upsert({ key: KEY, value: { off }, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
  cache = { at: Date.now(), off };
  return off;
}

/** Выключено у этой компании (без общих выключателей). settings — companies.settings из базы. */
export function companyOff(settings: unknown): Switch[] {
  const flags = (settings as { flags?: Record<string, unknown> } | null)?.flags ?? {};
  return SWITCHES.filter((k) => flags[k] === false);
}

/** Почему функция закрыта: выключил владелец платформы или её нет в тарифе. */
export function closedError(company: { off: Switch[]; plan: { name: string } | null }, feature: Feature) {
  return company.off.includes(feature)
    ? { error: `Функция «${FEATURE_LABEL[feature]}» сейчас отключена администрацией DexaAI.`, code: "feature_off", feature }
    : { error: `«${FEATURE_LABEL[feature]}» нет в тарифе ${company.plan?.name ?? ""}.`, code: "plan_required", feature };
}
