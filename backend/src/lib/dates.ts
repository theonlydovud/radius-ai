/** Дни по Ташкенту (UTC+5, без перехода на летнее время) для отчётов ассистента и MCP. */
export const dayStart = (d: string) => new Date(`${d}T00:00:00+05:00`).toISOString();
export const dayEnd = (d: string) => new Date(`${d}T23:59:59.999+05:00`).toISOString();
export const isDay = (d: unknown): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
