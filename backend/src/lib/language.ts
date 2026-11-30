/**
 * Язык ответа бота = язык клиента. Это правило главнее правил аккаунта: раньше правило
 * Radius «основной язык — узбекский» заставляло бота отвечать англоязычному клиенту
 * по-узбекски. Язык определяем сами по последним сообщениям клиента и прямо говорим
 * модели, на каком языке отвечать; если не понятно — общее правило «как пишет клиент».
 */

export type ClientLanguage = "ru" | "uz-latn" | "uz-cyrl" | "en";

const words = (text: string) => text.toLowerCase().match(/[\p{L}'ʻʼ‘’`]+/gu) ?? [];

// Узбекская латиница: характерные буквосочетания, слова и окончания.
const UZ_LATIN_WORDS = new Set([
  "salom", "assalomu", "alaykum", "assalom", "rahmat", "raxmat", "kerak", "qancha", "qanaqa", "nima", "nimaga", "yuk", "yuklar",
  "bor", "yo'q", "yoq", "bormi", "kerakmi", "iltimos", "men", "siz", "sizlar", "biz", "bu", "shu", "u", "ha", "xa", "yaxshi",
  "narxi", "narx", "qayerdan", "qayerga", "qachon", "qanday", "necha", "tonna", "bilan", "uchun", "va", "ham", "emas", "edi",
  "mumkin", "kerakli", "olib", "kelish", "jo'natish", "manzil", "aka", "opa", "xop", "xo'p", "mayli", "ok", "tel", "nomer",
]);
const UZ_LATIN_SUFFIX = /(dan|ga|da|ni|mi|lar|ning|miz|ingiz|yapti|moqchi|sizmi|kerak)$/;

const EN_WORDS = new Set([
  "the", "a", "an", "i", "you", "is", "are", "am", "was", "were", "be", "need", "want", "would", "like", "from", "to", "have",
  "has", "do", "does", "did", "what", "how", "much", "many", "price", "cost", "hello", "hi", "hey", "please", "call", "me",
  "we", "will", "my", "your", "can", "could", "ship", "shipping", "cargo", "truck", "trucks", "thanks", "thank", "yes", "no",
  "of", "for", "in", "on", "at", "with", "and", "or", "this", "that", "it", "there", "here", "where", "when", "send", "tomorrow",
  "today", "address", "office", "every", "day", "time", "long", "good", "ok", "okay", "sir", "about", "know", "tell",
]);

const RU_WORDS = new Set([
  "здравствуйте", "здрасте", "привет", "добрый", "день", "вечер", "утро", "мне", "нужно", "надо", "хочу", "хотел", "хотела",
  "сколько", "стоит", "цена", "груз", "из", "в", "на", "и", "что", "как", "это", "есть", "можно", "пожалуйста", "спасибо",
  "да", "нет", "у", "вас", "я", "мы", "вы", "он", "она", "а", "но", "по", "за", "до", "для", "с", "со", "от", "к", "о",
  "не", "ли", "когда", "где", "куда", "откуда", "какой", "какая", "какие", "будет", "можете", "подскажите", "интересует",
  "обучение", "доставка", "привезти", "отправить", "тонн", "контейнер", "ещё", "еще", "уже", "тоже",
]);
// Узбекская кириллица — в том числе без ў/қ/ғ/ҳ: многие пишут «йук», «урганмокчиман», «канча».
const UZ_CYRILLIC_WORDS = new Set([
  "ассалому", "ассалом", "алайкум", "салом", "рахмат", "раҳмат", "керак", "керакми", "қанча", "канча", "нима", "нимага",
  "юк", "йук", "йўқ", "йок", "бор", "борми", "илтимос", "мен", "сиз", "сизлар", "биз", "бу", "шу", "нархи", "нарх",
  "қаердан", "каердан", "қаерга", "каерга", "қачон", "качон", "қандай", "кандай", "неча", "билан", "учун", "ва",
  "ҳам", "хам", "мумкин", "мумкинми", "яхши", "хоп", "хўп", "ха", "ҳа", "йўк", "ока", "опа", "ака", "укам", "менга",
  "сизга", "ўрганмоқчиман", "урганмокчиман", "ўқимоқчиман", "укимокчиман", "курсингиз", "курсларингиз", "онлайин",
  "қилинг", "килинг", "беринг", "айтинг", "ёзинг", "тушунтиринг", "қанака", "канака", "кўп", "куп", "оз", "кам", "жуда",
]);
// Узбекские окончания (глаголы, падежи, притяжательные) — работают и без ў/қ/ғ/ҳ.
const UZ_CYR_SUFFIX = /(моқчиман|мокчиман|моқчимиз|мокчимиз|япман|япсиз|япти|япмиз|ман|миз|сиз|ингиз|имиз|лар|ларни|ларга|дан|тан|га|ка|қа|да|ни|ми|ади|йди|ган|кан|қан|ди|дим|динг|мокчи|моқчи|иш|дими|ими|иса|йса|сам|сак)$/;
// Русские окончания и буквы, которых в узбекской кириллице нет (ы, щ, э в середине слова).
const RU_SUFFIX = /(ться|тся|ешь|ете|ает|яет|ует|ого|его|ому|ему|ыми|ими|ая|яя|ое|ее|ые|ие|ый|ий|ой|ость|ение|ание)$/;

/** Язык одного текста или null, если по нему не понять (цифры, «ok», стикер). */
export function detectLanguage(text: string): ClientLanguage | null {
  const w = words(text);
  if (!w.length) return null;

  const cyr = w.filter((x) => /[Ѐ-ӿ]/.test(x));
  const lat = w.filter((x) => /^[a-z'ʻʼ‘’`]+$/.test(x));

  if (cyr.length > lat.length) {
    // Узбекская кириллица против русского — по очкам: специальные буквы, слова, окончания.
    let uz = (text.match(/[ўқғҳ]/gi) ?? []).length * 2;
    let ru = (text.match(/[ыщ]/gi) ?? []).length;
    for (const x of cyr) {
      const inUz = UZ_CYRILLIC_WORDS.has(x);
      const inRu = RU_WORDS.has(x);
      if (inUz) uz += 1.5;
      if (inRu) ru += 1;
      if (!inUz && !inRu && x.length > 3) {
        if (UZ_CYR_SUFFIX.test(x)) uz += 0.75;
        if (RU_SUFFIX.test(x)) ru += 0.75;
      }
    }
    if (uz > ru) return "uz-cyrl";
    if (ru > uz) return "ru";
    return null; // не понять — пусть модель ориентируется по переписке
  }
  if (!lat.length) return null;

  // o' g' oʻ gʻ — почти наверняка узбекский.
  const uzMarks = (text.match(/[og][''ʻʼ‘’`]/gi) ?? []).length;
  let uz = uzMarks * 2;
  let en = 0;
  for (const x of lat) {
    const n = x.replace(/[ʻʼ‘’`]/g, "'");
    if (UZ_LATIN_WORDS.has(n)) uz += 1;
    else if (n.length > 4 && UZ_LATIN_SUFFIX.test(n) && !EN_WORDS.has(n)) uz += 0.5;
    if (EN_WORDS.has(n)) en += 1;
    // Сочетания, которых нет в английских словах, но частые в узбекских: q без u, x между гласными, sh/ch + гласная в начале.
    if (/q(?!u)/.test(n)) uz += 0.5;
  }
  if (uz === 0 && en === 0) return null;
  if (en > uz) return "en";
  if (uz > en) return "uz-latn";
  return null;
}

/** Язык клиента: по последнему сообщению, а если по нему не понять — по предыдущим. */
export function clientLanguage(latest: string, history: { role: string; text: string }[] = []): ClientLanguage | null {
  const own = detectLanguage(latest);
  if (own) return own;
  const previous = history.filter((h) => h.role === "user").map((h) => h.text).reverse();
  for (const text of previous.slice(0, 6)) {
    const lang = detectLanguage(text);
    if (lang) return lang;
  }
  return null;
}

const NAME: Record<ClientLanguage, string> = {
  ru: "на русском языке",
  "uz-latn": "на узбекском языке латиницей",
  "uz-cyrl": "на узбекском языке кириллицей",
  en: "на английском языке (in English)",
};

const SHORT: Record<ClientLanguage, string> = {
  ru: "Reply in Russian only.",
  "uz-latn": "Reply in Uzbek (Latin script) only.",
  "uz-cyrl": "Reply in Uzbek (Cyrillic script) only.",
  en: "Reply in English only.",
};

/** Реплика клиента для выбора языка: что напечатал и что сказал голосом (расшифровка). */
export type LangTurn = { role: string; typed: string; spoken: string };

/**
 * Язык ответа, когда в переписке есть голосовые или картинки. Описания картинок (они на русском)
 * на язык не влияют. Язык — как в голосовом; алфавит для узбекского — как в последнем узбекском
 * сообщении, которое клиент напечатал сам. Ничего не понятно — узбекский латиницей.
 */
export function mediaReplyLanguage(before: LangTurn[], pending: LangTurn[]): ClientLanguage {
  const client = [...before, ...pending].filter((t) => t.role === "user");
  const all = (t: LangTurn) => [t.typed, t.spoken].filter(Boolean).join(" ");
  const candidates = [pending.map(all).join(" "), ...before.filter((t) => t.role === "user").reverse().slice(0, 6).map(all)];
  const lang = candidates.map(detectLanguage).find(Boolean);
  if (lang === "ru" || lang === "en") return lang;
  const script = client.map((t) => detectLanguage(t.typed)).reverse().find((l) => l === "uz-latn" || l === "uz-cyrl");
  return script ?? "uz-latn";
}

/**
 * Пометка к последнему сообщению клиента, которое уходит в модель (в базу не пишется).
 * Системную инструкцию модель на длинных узбекских правилах всё равно иногда забывала;
 * указание в самом сообщении она соблюдает.
 */
export function withLanguageHint(latest: string, history: { role: string; text: string }[] = [], known?: ClientLanguage) {
  const lang = known ?? clientLanguage(latest, history);
  return lang ? `${latest}\n\n[${SHORT[lang]}]` : latest;
}

/** Добавляется в самый конец системной инструкции — после правил аккаунта, чтобы перекрыть их. */
export function replyLanguageRule(latest: string, history: { role: string; text: string }[] = [], known?: ClientLanguage) {
  const lang = known ?? clientLanguage(latest, history);
  const base = `## ЯЗЫК ОТВЕТА — главнее любых правил выше
- Отвечай на том языке, на котором пишет клиент, и тем же алфавитом. Клиент перешёл на другой язык — переходи вслед за ним.
- Правила выше вроде «основной язык — узбекский» или «первый ответ — на узбекском» действуют, только если язык клиента правда не понять (одно «ok», стикер, только цифры).
- Факты из базы знаний и готовые фразы из правил (например «Передаю менеджеру, он свяжется с вами») переводи на язык клиента — не копируй их на языке правил.
- Если последнее сообщение клиента — только номер телефона, цифры или стикер, отвечай на языке его предыдущих сообщений.
- Узбекский кириллицей часто пишут без букв ў, қ, ғ, ҳ («йук», «урганмокчиман», «канча») — это узбекский, а не русский: отвечай по-узбекски кириллицей.
- Не смешивай языки в одном сообщении.`;
  return lang ? `${base}\n- Клиент пишет ${NAME[lang]}. Весь ответ — только ${NAME[lang]}.` : base;
}
