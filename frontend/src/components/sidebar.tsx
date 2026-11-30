"use client";

import { leadsTitle, partnersTitle } from "@/lib/lead-meta";
import { Truck } from "lucide-react";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  MessageSquareText,
  Sparkles,
  BookOpen,
  ClipboardList,
  BarChart3,
  Inbox,
  Settings,
  Menu,
  X,
  LogOut,
  Users,
  GraduationCap,
} from "lucide-react";
import { DexaMark, DexaWordmark } from "@/components/brand/dexa-logo";
import { FullscreenButton } from "@/components/fullscreen-button";
import { LangSwitcher, ThemeToggle } from "@/components/prefs";
import { PlanCard } from "@/components/plan-card";
import { TelegramLinkButton } from "@/components/telegram-link-button";
import { hasFeature, logout, useCurrentUser, type Feature } from "@/components/current-user";
import { cn, initials } from "@/lib/utils";
import { t } from "@/lib/i18n";

type NavItem = { href: string; label: string; icon: typeof Sparkles; feature?: Feature; partners?: boolean; learning?: boolean };

/** Пункты меню. feature — закрыто тарифом: пункт скрыт, а API отвечает 403. */
const NAV_ITEMS: NavItem[] = [
  { href: "/assistant", get label() { return t("ИИ ассистент"); }, icon: Sparkles, feature: "assistant" },
  { href: "/playground", get label() { return t("Диалог с ИИ"); }, icon: MessageSquareText },
  // «Роль ИИ» — один промпт вместо прежних «Знаний ИИ» и «Правил общения».
  { href: "/ai-role", get label() { return t("Роль ИИ"); }, icon: BookOpen },
  { href: "/learning", get label() { return t("Обучение"); }, icon: GraduationCap, learning: true },
  { href: "/leads", get label() { return leadsTitle(); }, icon: ClipboardList },
  { href: "/partners", get label() { return partnersTitle(); }, icon: Truck, partners: true },
  { href: "/stats", get label() { return t("Статистика"); }, icon: BarChart3, feature: "stats" },
  { href: "/inbox", get label() { return t("История чатов"); }, icon: Inbox, feature: "chat_history" },
  { href: "/settings", get label() { return t("Настройки"); }, icon: Settings },
];

function Brand() {
  const { company } = useCurrentUser();
  return (
    <div className="flex items-center gap-2">
      <DexaMark size={30} />
      <div className="leading-tight">
        <DexaWordmark className="block text-[15px] text-slate-900" />
        <p className="text-[11px] text-slate-400">{company.name}</p>
      </div>
    </div>
  );
}

/** Кто вошёл, смена пользователя (компания остаётся) и полный выход. */
function UserMenu() {
  const { user } = useCurrentUser();
  return (
    <div className="border-t border-slate-200 p-3">
      <div className="flex items-center gap-3 px-2 py-1.5">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#7A6CFF] to-[#8E5CF7] text-xs font-medium text-white">
          {initials(user.name)}
        </span>
        <span className="min-w-0 leading-tight">
          <span className="block truncate text-xs font-medium text-slate-800">{user.name}</span>
          <span className="block truncate text-[11px] text-slate-400">{user.roleLabel}</span>
        </span>
      </div>
      <div className="px-2 pb-1">
        <TelegramLinkButton compact />
      </div>
      <div className="mt-1 grid grid-cols-2 gap-1">
        <button
          type="button"
          onClick={() => logout("user")}
          className="flex items-center justify-center gap-1.5 rounded-md px-2 py-2 text-[11px] text-slate-500 hover:bg-slate-50 hover:text-slate-800"
        >
          <Users className="h-3.5 w-3.5" />
          {t("Сменить")}</button>
        <button
          type="button"
          onClick={() => logout("all")}
          className="flex items-center justify-center gap-1.5 rounded-md px-2 py-2 text-[11px] text-slate-500 hover:bg-slate-50 hover:text-red-600"
        >
          <LogOut className="h-3.5 w-3.5" />
          {t("Выйти")}</button>
      </div>
    </div>
  );
}

/** Содержимое меню — общее для десктопного сайдбара и мобильной шторки. */
function useNavItems() {
  const { company } = useCurrentUser();
  // «Водители» (партнёры) — только у компаний, где включён приём контактов партнёров.
  return NAV_ITEMS.filter((i) => (!i.feature || hasFeature(company, i.feature)) && (!i.partners || company.settings?.modules?.partners === true) && (!i.learning || company.settings?.flags?.learning === true));
}

/** Событие окна: по предложению «Обучения» приняли решение — счётчик в меню нужно обновить. */
export const LEARNING_CHANGED = "dexa:learning";

/** Сколько предложений «Обучения» ждёт решения; обновляется при переходах и раз в 5 минут. */
function useLearningCount(pathname: string | null) {
  const { company } = useCurrentUser();
  const enabled = company.settings?.flags?.learning === true;
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const load = () =>
      fetch("/api/learning?count=1", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => j?.data && setCount(j.data.count))
        .catch(() => {});
    load();
    const timer = setInterval(load, 5 * 60_000);
    window.addEventListener(LEARNING_CHANGED, load);
    return () => {
      clearInterval(timer);
      window.removeEventListener(LEARNING_CHANGED, load);
    };
  }, [enabled, pathname]);
  return count;
}

function NavContent({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  const items = useNavItems();
  const learningCount = useLearningCount(pathname);

  return (
    <>
      <nav className="flex-1 space-y-0.5 px-3">
        {items.map((item) => {
          // Страница «Аккаунты» открывается из «Настроек» — подсвечиваем их.
          const active = pathname?.startsWith(item.href) || (item.href === "/settings" && pathname?.startsWith("/accounts"));
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors md:py-2",
                active
                  ? "bg-brand-soft font-medium text-brand"
                  : "text-slate-500 hover:bg-slate-50 hover:text-slate-800"
              )}
            >
              <Icon className="h-4 w-4" />
              {item.label}
              {item.learning && learningCount > 0 && (
                <span className="ml-auto rounded-full bg-brand px-1.5 py-0.5 text-[11px] font-medium leading-none text-white">{learningCount}</span>
              )}
            </Link>
          );
        })}
      </nav>

      <div className="px-3 pb-1">
        <div className="flex items-center gap-1">
          <FullscreenButton />
          <ThemeToggle />
          <LangSwitcher up />
        </div>
      </div>
      <PlanCard onNavigate={onNavigate} />
      <UserMenu />
    </>
  );
}

/** Сайдбар для экранов от планшета и шире. */
export function Sidebar() {
  return (
    <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-r border-slate-200 bg-surface md:flex">
      <div className="px-5 py-5">
        <Brand />
      </div>
      <NavContent />
    </aside>
  );
}

/** Телефон: верхняя панель с кнопкой меню и выезжающая шторка. */
export function MobileNav() {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const current = NAV_ITEMS.find((i) => pathname?.startsWith(i.href));

  // Пока шторка открыта, страница под ней не прокручивается.
  useEffect(() => {
    document.body.style.overflow = open ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [open]);

  return (
    <>
      <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b border-slate-200 bg-surface/95 px-4 backdrop-blur md:hidden">
        <Brand />
        <div className="flex items-center gap-2">
          {current && <span className="max-w-[9rem] truncate text-xs text-slate-500">{current.label}</span>}
          <FullscreenButton />
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100"
            aria-label={t("Открыть меню")}
          >
            <Menu className="h-5 w-5" />
          </button>
        </div>
      </header>

      {open && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div className="absolute inset-0 bg-black/50" onClick={() => setOpen(false)} />
          <aside className="absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col bg-surface shadow-xl">
            <div className="flex items-center justify-between px-5 py-4">
              <Brand />
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"
                aria-label={t("Закрыть меню")}
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <NavContent onNavigate={() => setOpen(false)} />
          </aside>
        </div>
      )}
    </>
  );
}
