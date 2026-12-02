"use client";

import { t } from "@/lib/i18n";

/**
 * Файлы на платформе — до 4,5 МБ: столько Vercel пропускает в одном запросе.
 * Фото сначала сжимаем прямо в браузере, поэтому лимит почти всегда касается только PDF и документов.
 */
export const MAX_FILE_BYTES = 4_500_000;

const COMPRESS_FROM = 400_000;
const MAX_SIDE = 1600;

/** Фото больше 400 КБ → JPEG до 1600 px по длинной стороне. Не вышло (например, HEIC) — файл как есть. */
export async function prepareFile(file: File): Promise<File> {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size <= COMPRESS_FROM) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d")!;
    // Прозрачный фон PNG в JPEG стал бы чёрным.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

export const tooBig = (file: File) => t("«{0}» больше 4,5 МБ — уменьшите файл или разделите его на части.", file.name);

export function formatSize(bytes: number) {
  return bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} КБ` : `${(bytes / 1_000_000).toFixed(1).replace(".", ",")} МБ`;
}

export type Uploaded = { receipt: string; file: { id: string; name: string; mime: string; size: number } };

/** Загрузить файл в хранилище. Квитанцию передаём при создании или изменении заявки. */
export async function uploadFile(file: File): Promise<Uploaded> {
  if (file.size > MAX_FILE_BYTES) throw new Error(tooBig(file));
  const res = await fetch("/api/files", {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream", "x-file-name": encodeURIComponent(file.name) },
    body: file,
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 413) throw new Error(tooBig(file));
  if (!res.ok) throw new Error(json.error ?? t("Не удалось загрузить «{0}».", file.name));
  return json.data;
}

/** Адрес файла заявки. download — скачать, а не открыть. */
export const fileUrl = (leadId: string, fileId: string, download = false) => `/api/files/${leadId}/${fileId}${download ? "?download=1" : ""}`;
