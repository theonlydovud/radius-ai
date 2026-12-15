/**
 * Код продавца DexaAI: из реферальной ссылки dexa.uz/register?ref=<код> или введённый промокод.
 * Запоминается в браузере на 60 дней — человек может зарегистрироваться не сразу.
 */
const KEY = "dexa_ref";
const TTL_MS = 60 * 86_400_000;

export const cleanRef = (v: string | null | undefined) => {
  const s = String(v ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{4,16}$/.test(s) ? s : "";
};

/** Код из адреса (?ref=) — запомнить. Возвращает действующий код или "". */
export function rememberRef(fromUrl?: string | null) {
  try {
    const code = cleanRef(fromUrl);
    if (code) localStorage.setItem(KEY, JSON.stringify({ code, at: Date.now() }));
    const saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (saved?.code && Date.now() - saved.at < TTL_MS) return cleanRef(saved.code);
  } catch {
    /* приватный режим — без запоминания */
  }
  return cleanRef(fromUrl);
}
