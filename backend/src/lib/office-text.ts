import { inflateRawSync } from "node:zlib";
import type { Part } from "@google/generative-ai";

/**
 * Файлы для ИИ-ассистента уходят в Gemini вместе с сообщением. В хранилище — только если их
 * прикрепляют к заявке (lib/assistant.ts, attach_files).
 * Картинки, PDF и аудио модель читает сама. Word, Excel и PowerPoint она не читает — из них мы
 * достаём текст (это ZIP-архивы с XML внутри; отдельные библиотеки для этого не нужны).
 */

const MAX_TEXT = 60_000;
const MAX_UNZIPPED = 20_000_000; // защита от «ZIP-бомбы»

export type AssistantFile = { name: string; mime: string; buf: Buffer };

const INLINE = /^(image\/(png|jpeg|webp|heic|heif)|application\/pdf|audio\/[\w.+-]+)$/;
const ext = (name: string) => name.toLowerCase().split(".").pop() ?? "";

/** Файл → части запроса к Gemini. */
export function fileParts(f: AssistantFile): Part[] {
  const label = { text: `[Файл «${f.name}»]` };
  if (INLINE.test(f.mime)) return [label, { inlineData: { mimeType: f.mime, data: f.buf.toString("base64") } }];
  const e = ext(f.name);
  try {
    let text: string | null = null;
    if (f.mime.startsWith("text/") || ["txt", "csv", "tsv", "json", "md"].includes(e)) text = f.buf.toString("utf8");
    else if (e === "docx") text = docxText(f.buf);
    else if (e === "xlsx") text = xlsxText(f.buf);
    else if (e === "pptx") text = pptxText(f.buf);
    if (text !== null) {
      const clipped = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (дальше обрезано)` : text;
      return [{ text: `${label.text}\n${clipped.trim() || "(пусто)"}` }];
    }
  } catch (e: any) {
    console.warn(`[assistant] файл «${f.name}» не прочитан: ${e?.message ?? e}`);
    return [{ text: `${label.text} — не получилось прочитать файл.` }];
  }
  return [{ text: `${label.text} — такой формат я не читаю. Подходят фото, PDF, Word, Excel, PowerPoint и текст.` }];
}

// ---------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------

function unzip(buf: Buffer, want: (name: string) => boolean) {
  let end = buf.length - 22;
  const stop = Math.max(0, buf.length - 65_557);
  while (end >= stop && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < stop) throw new Error("файл повреждён или это не документ Office");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  let total = 0;
  for (let i = 0; i < count && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + skip;
    if (!want(name) || local + 30 > buf.length) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    const data = method === 0 ? raw : method === 8 ? inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED }) : null;
    if (!data) continue;
    total += data.length;
    if (total > MAX_UNZIPPED) throw new Error("документ слишком большой");
    out.set(name, data);
  }
  return out;
}

const entities = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
const strip = (xml: string) => entities(xml.replace(/<[^>]+>/g, ""));
/** Отсортировать slide1, slide2, …, slide10 по номеру. */
const byNumber = (a: string, b: string) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

function docxText(buf: Buffer) {
  const xml = unzip(buf, (n) => n === "word/document.xml").get("word/document.xml")?.toString("utf8");
  if (!xml) throw new Error("в документе нет текста");
  return strip(xml.replace(/<w:tab\/>/g, "\t").replace(/<\/w:p>/g, "\n").replace(/<w:br\/>/g, "\n"));
}

function pptxText(buf: Buffer) {
  const files = unzip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  return [...files.keys()]
    .sort(byNumber)
    .map((n, i) => `Слайд ${i + 1}:\n${strip(files.get(n)!.toString("utf8").replace(/<\/a:p>/g, "\n"))}`)
    .join("\n\n");
}

/** Номер столбца из адреса ячейки: A → 0, B → 1, AA → 26. */
function column(ref: string) {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function xlsxText(buf: Buffer) {
  const files = unzip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [...(files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => entities(t[1])).join("")
  );
  const sheets = [...files.keys()].filter((n) => n.includes("worksheets")).sort(byNumber);
  return sheets
    .map((name, i) => {
      const xml = files.get(name)!.toString("utf8");
      const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((row) => {
        const cells: string[] = [];
        for (const c of row[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = c[1];
          const ref = attrs.match(/r="([A-Z]+\d+)"/)?.[1];
          const type = attrs.match(/t="(\w+)"/)?.[1];
          const v = c[2]?.match(/<v>([\s\S]*?)<\/v>/)?.[1];
          const value = type === "s" ? shared[Number(v)] ?? "" : type === "inlineStr" ? strip(c[2] ?? "") : entities(v ?? "");
          const at = ref ? column(ref) : cells.length;
          if (at >= 0 && at < 200) cells[at] = value;
        }
        return Array.from(cells, (x) => x ?? "").join("\t").replace(/\t+$/, "");
      });
      return `Лист ${i + 1}:\n${rows.filter(Boolean).join("\n")}`;
    })
    .join("\n\n");
}
