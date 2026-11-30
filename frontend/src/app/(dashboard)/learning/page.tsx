"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, GraduationCap, Loader2, Pencil, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCurrentUser } from "@/components/current-user";
import { LEARNING_CHANGED } from "@/components/sidebar";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/utils";

type Suggestion = {
  id: string;
  account_id: string;
  question: string;
  answer: string;
  fact: string;
  section: string | null;
  conflict_quote: string | null;
  created_at: string;
  accounts: { account_name: string } | null;
};

/**
 * «Обучение»: факты из ответов сотрудников. Без нажатия «Добавить» в знания бота ничего не попадает:
 * менеджер мог дать скидку одному клиенту, а бот начал бы обещать её всем.
 */
export default function LearningPage() {
  const { company } = useCurrentUser();
  const enabled = company.settings?.flags?.learning === true;
  const [items, setItems] = useState<Suggestion[] | null>(null);
  const [sections, setSections] = useState<Record<string, string[]>>({});
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/learning", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      setItems(json.data.suggestions);
      setSections(json.data.sections);
    } catch (e: any) {
      setError(e?.message || t("Не удалось загрузить."));
    }
  }, []);

  useEffect(() => {
    if (enabled) void load();
  }, [enabled, load]);

  const accounts = new Set(items?.map((i) => i.account_id)).size;

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-lg font-semibold text-slate-900">{t("Обучение")}</h1>
        <p className="mt-1 max-w-2xl text-sm text-slate-500">
          {t("Факты из ответов ваших сотрудников, которые пригодятся другим клиентам. Раз в сутки, ночью, мы разбираем чаты, где писал человек. В «Роль ИИ» факт попадёт, только если вы нажмёте «Добавить».")}
        </p>
      </div>

      {!enabled ? (
        <Card className="max-w-2xl p-8 text-center text-sm text-slate-500">{t("Функция сейчас отключена администрацией DexaAI.")}</Card>
      ) : error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : !items ? (
        <p className="flex items-center gap-2 text-sm text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin" /> {t("Загрузка...")}
        </p>
      ) : items.length === 0 ? (
        <Card className="flex max-w-2xl flex-col items-center gap-2 p-10 text-center">
          <GraduationCap className="h-6 w-6 text-slate-300" />
          <p className="text-sm text-slate-500">{t("Новых предложений нет. Они появляются утром, если накануне сотрудники отвечали клиентам.")}</p>
        </Card>
      ) : (
        <div className="max-w-3xl space-y-3">
          {items.map((s) => (
            <SuggestionCard
              key={s.id}
              s={s}
              sections={sections[s.account_id] ?? []}
              showAccount={accounts > 1}
              onDone={() => {
                setItems((prev) => prev?.filter((x) => x.id !== s.id) ?? null);
                window.dispatchEvent(new Event(LEARNING_CHANGED));
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SuggestionCard({ s, sections, showAccount, onDone }: { s: Suggestion; sections: string[]; showAccount: boolean; onDone: () => void }) {
  const [editing, setEditing] = useState(false);
  const [fact, setFact] = useState(s.fact);
  const [section, setSection] = useState(s.section ?? "");
  const [keepOld, setKeepOld] = useState(false);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState("");

  async function decide(action: "approve" | "reject") {
    setBusy(action);
    setError("");
    try {
      const res = await fetch("/api/learning", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: s.id, action, ...(action === "approve" && editing ? { fact, section, keep_old: keepOld } : {}) }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error);
      onDone();
    } catch (e: any) {
      setError(e?.message || t("Не удалось сохранить."));
      setBusy(null);
    }
  }

  return (
    <Card className="p-4 sm:p-5">
      <p className="mb-3 text-xs text-slate-400">
        {formatDate(s.created_at)}
        {showAccount && s.accounts ? ` · ${s.accounts.account_name}` : ""}
      </p>
      <dl className="space-y-2 text-sm">
        <div>
          <dt className="text-xs text-slate-400">{t("Вопрос клиента")}</dt>
          <dd className="whitespace-pre-wrap text-slate-800">{s.question}</dd>
        </div>
        <div>
          <dt className="text-xs text-slate-400">{t("Ответ сотрудника")}</dt>
          <dd className="whitespace-pre-wrap text-slate-800">{s.answer}</dd>
        </div>
      </dl>

      <div className="mt-3 rounded-lg bg-brand-soft p-3">
        {editing ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>{t("Формулировка для «Роли ИИ»")}</Label>
              <Textarea value={fact} onChange={(e) => setFact(e.target.value)} maxLength={2000} rows={3} />
            </div>
            {(!s.conflict_quote || keepOld) && (
              <div className="space-y-1.5">
                <Label>{t("Куда добавить")}</Label>
                <Input value={section} onChange={(e) => setSection(e.target.value)} list={`sections-${s.id}`} placeholder={t("Дополнения")} />
                <datalist id={`sections-${s.id}`}>
                  {sections.map((x) => (
                    <option key={x} value={x} />
                  ))}
                </datalist>
              </div>
            )}
            {s.conflict_quote && (
              <label className="flex items-center gap-2 text-xs text-slate-600">
                <input type="checkbox" checked={keepOld} onChange={(e) => setKeepOld(e.target.checked)} />
                {t("Не заменять старый текст, а добавить рядом")}
              </label>
            )}
          </div>
        ) : (
          <>
            <p className="text-xs text-slate-500">
              {s.conflict_quote ? t("Предлагаем записать вместо старого текста") : t("Предлагаем добавить в раздел «{0}»", s.section || t("Дополнения"))}
            </p>
            <p className="mt-1 whitespace-pre-wrap text-sm font-medium text-slate-900">{s.fact}</p>
          </>
        )}
      </div>

      {s.conflict_quote && (
        <div className="mt-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
          <p className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {s.section ? t("Противоречит разделу «{0}»", s.section) : t("Противоречит тому, что бот знает сейчас")}
          </p>
          <p className="mt-1 whitespace-pre-wrap">«{s.conflict_quote}»</p>
          <p className="mt-1 opacity-80">
            {editing && keepOld ? t("Старый текст останется, и у бота будет два разных ответа. Лучше поправьте «Роль ИИ».") : t("После добавления этот текст будет заменён.")}
          </p>
        </div>
      )}

      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => decide("approve")} disabled={busy !== null || !fact.trim()}>
          {busy === "approve" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
          {t("Добавить")}
        </Button>
        {!editing && (
          <Button size="sm" variant="outline" onClick={() => setEditing(true)} disabled={busy !== null}>
            <Pencil className="h-3.5 w-3.5" />
            {t("Изменить и добавить")}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => decide("reject")} disabled={busy !== null}>
          {busy === "reject" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
          {t("Отклонить")}
        </Button>
      </div>
    </Card>
  );
}
