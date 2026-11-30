import { createAdminClient } from "../lib/supabase/server";
import { effectiveSettings, invalidateAuthCache } from "../lib/auth";
import { closedError } from "../lib/switches";
import { applyTemplate, normalizeSettings, STAGE_KEYS, TEMPLATES, type Template } from "../lib/company-settings";
import { companyAiStatus } from "../lib/ai-key";
import type { RouteContext } from "../index";

/**
 * Настройки компании (только руководитель):
 *   GET /api/settings/company → { settings, deal_available, deadlines_available }
 *   PUT /api/settings/company { template?, stages?, lost_reasons?, terms?, modules?, partners?, deal?, deadlines?, work?, pause? }
 *
 * template — применить шаблон бизнеса (этапы, причины, термины, блок сделки берутся из него).
 * stages — только переименовать этапы, которые уже есть (добавлять и удалять — позже, этап 2 ТЗ).
 * Блок сделки — тарифы Business и Pro; контроль сроков — там же и только при 2+ сотрудниках.
 */
export async function GET(_req: Request, ctx: RouteContext) {
  const company = ctx.auth!.company;
  // Настройки — прямо из базы, не из кэша сессии: страница настроек должна видеть только что сохранённое.
  const { data: row } = await createAdminClient().from("companies").select("settings").eq("id", company.id).maybeSingle();
  const settings = row ? effectiveSettings(normalizeSettings(row.settings), company) : company.settings;
  // ai: shared — общий ключ Gemini; own — свой ключ компании; broken — свой ключ не расшифровать.
  return Response.json({
    data: {
      settings,
      deal_available: company.features.deal,
      deadlines_available: company.features.lead_transfer && company.staff_count >= 2,
      ai: await companyAiStatus(company.id),
    },
  });
}

export async function PUT(req: Request, ctx: RouteContext) {
  const company = ctx.auth!.company;
  const body = await req.json().catch(() => ({}));
  const supabase = createAdminClient();
  const bad = (error: string, extra: Record<string, unknown> = {}) => Response.json({ error, ...extra }, { status: extra.code ? 403 : 400 });

  const { data: row } = await supabase.from("companies").select("settings").eq("id", company.id).maybeSingle();
  let current = normalizeSettings(row?.settings);
  const { flags } = current;
  // Владелец платформы временно выключил функцию: в форме она выглядит выключенной, но выбор компании
  // не трогаем — когда функцию включат, всё будет как раньше.
  const dealOff = company.off.includes("deal");

  if (body.template !== undefined) {
    if (!(TEMPLATES as readonly string[]).includes(body.template)) return bad("Неизвестный шаблон.");
    current = applyTemplate(current, body.template as Template);
    if (!company.features.deal && !dealOff) current.deal.enabled = false;
  }

  // Переименовать можно только существующие этапы.
  const stages = { ...current.stages };
  if (body.stages && typeof body.stages === "object") {
    for (const key of STAGE_KEYS) {
      const v = body.stages[key];
      if (v === undefined) continue;
      if (stages[key] === null) return bad("Этот этап выключен в вашем шаблоне.");
      if (typeof v !== "string" || !v.trim()) return bad("Название этапа не может быть пустым.");
      stages[key] = v;
    }
  }

  // Выключатели функций (flags) здесь не сохраняются: их меняет только владелец платформы (routes/platform.ts).
  const { flags: _flags, pause, ...next } = normalizeSettings({
    soft_pause: { ...current.pause, ...(body.pause ?? {}) },
    template: current.template,
    stages,
    lost_reasons: body.lost_reasons ?? current.lost_reasons,
    terms: { ...current.terms, ...(body.terms ?? {}) },
    modules: { ...current.modules, ...(body.modules ?? {}) },
    partners: { ...current.partners, ...(body.partners ?? {}) },
    deal: { ...current.deal, ...(body.deal ?? {}) },
    deadlines: { ...current.deadlines, ...(body.deadlines ?? {}) },
    work: { ...current.work, ...(body.work ?? {}) },
  });
  if (Array.isArray(body.lost_reasons) && next.lost_reasons.length < 2) return bad("Оставьте хотя бы одну причину, кроме «Другое».");

  if (dealOff) next.deal.enabled = current.deal.enabled;
  if (company.off.includes("lead_transfer")) next.modules.deadlines = current.modules.deadlines;
  if (!dealOff && next.deal.enabled && !company.features.deal) {
    return Response.json(closedError(company, "deal"), { status: 403 });
  }
  if (next.modules.deadlines && !current.modules.deadlines) {
    if (!company.features.lead_transfer) return Response.json(closedError(company, "lead_transfer"), { status: 403 });
    if (company.staff_count < 2) return bad("Контроль сроков нужен, когда в кабинете 2 и больше сотрудников.");
  }

  // Паузу сохраняем, только если её меняли: иначе значение по умолчанию закрепилось бы за компанией навсегда.
  // Остальное в settings (например, свой ключ Gemini — ai) не трогаем.
  const { error } = await supabase.from("companies").update({ settings: { ...(row?.settings ?? {}), ...next, ...(body.pause ? { soft_pause: pause } : {}) } }).eq("id", company.id);
  if (error) {
    const hint = /settings/.test(error.message) ? " Выполните migration-deals.sql в Supabase." : "";
    return Response.json({ error: error.message + hint }, { status: 500 });
  }
  invalidateAuthCache();
  return Response.json({
    data: { settings: effectiveSettings({ ...next, flags, pause }, company), deal_available: company.features.deal, deadlines_available: company.features.lead_transfer && company.staff_count >= 2 },
  });
}
