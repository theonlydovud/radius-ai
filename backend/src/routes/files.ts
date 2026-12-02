import { createAdminClient } from "../lib/supabase/server";
import { fetchStoredFile, FilesError, fileReceipt, leadFiles, MAX_FILE_BYTES, storeFile } from "../lib/files";
import type { AuthUser } from "../lib/auth";
import type { RouteContext } from "../index";

/**
 * Файлы заявок (lib/files.ts):
 *   POST /api/files  тело — сам файл (до 4,4 МБ), заголовок x-file-name — имя (encodeURIComponent)
 *        → { receipt, file } — квитанцию браузер передаёт при создании или изменении заявки
 *   GET  /api/files/:leadId/:fileId[?download=1] — открыть файл. Менеджер — только в своих заявках.
 */

const json = (data: unknown, status = 200) => Response.json(data, { status });
const off = (auth: AuthUser) => (auth.company.settings.flags.files ? null : json({ error: "Файлы сейчас отключены администрацией DexaAI.", code: "feature_off" }, 403));

export async function POST(req: Request, ctx: RouteContext) {
  const auth = ctx.auth!;
  const closed = off(auth);
  if (closed) return closed;
  if (Number(req.headers.get("content-length")) > MAX_FILE_BYTES) return json({ error: "Файл больше 4,4 МБ." }, 413);
  let name = "file";
  try {
    name = decodeURIComponent(req.headers.get("x-file-name") ?? "file");
  } catch {
    /* имя с ошибкой кодировки — оставим «file» */
  }
  const mime = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  try {
    const buf = Buffer.from(await req.arrayBuffer());
    const file = await storeFile(buf, name, mime, `${auth.company.name} · ${auth.name} · ${name}`, auth.name);
    return json({ data: { receipt: fileReceipt(auth.company.id, file), file: { id: file.id, name: file.name, mime: file.mime, size: file.size } } });
  } catch (e: any) {
    if (e instanceof FilesError) return json({ error: e.message }, e.status);
    console.error(`[files] ${e?.message ?? e}`);
    return json({ error: "Не удалось сохранить файл. Попробуйте ещё раз." }, 500);
  }
}

/** Показать прямо в браузере можно только то, что не выполнит код на нашем домене. */
const INLINE = /^(image\/(jpeg|png|gif|webp)|application\/pdf|text\/plain)$/;

export async function GET(req: Request, { params, auth }: RouteContext) {
  const { data: lead } = await createAdminClient()
    .from("leads")
    .select("id, kind, manager_id, collected_data")
    .eq("id", params.leadId)
    .eq("company_id", auth!.company.id)
    .maybeSingle();
  // Менеджер видит файлы своих заявок и общей базы партнёров — как и сами заявки.
  const allowed = lead && (auth!.role !== "manager" || lead.manager_id === auth!.manager_id || lead.kind === "partner");
  const file = allowed ? leadFiles(lead).find((f) => f.id === params.fileId) : null;
  if (!file) return json({ error: "Файл не найден." }, 404);
  try {
    const res = await fetchStoredFile(file.file_id);
    const inline = INLINE.test(file.mime) && !new URL(req.url).searchParams.has("download");
    const headers = new Headers({
      "Content-Type": inline ? file.mime : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      // Файл по этому адресу не меняется: браузер держит его у себя и не тратит повторно трафик.
      "Cache-Control": "private, max-age=604800, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    if (file.mime !== "application/pdf") headers.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:");
    const length = res.headers.get("content-length");
    if (length) headers.set("Content-Length", length);
    return new Response(res.body, { headers });
  } catch (e: any) {
    if (e instanceof FilesError) return json({ error: e.message }, e.status);
    console.error(`[files] выдача: ${e?.message ?? e}`);
    return json({ error: "Не удалось открыть файл." }, 502);
  }
}
