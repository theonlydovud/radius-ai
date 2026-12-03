import type { Metadata } from "next";
import Link from "next/link";
import { DexaLogo } from "@/components/brand/dexa-logo";

/**
 * Документация коннектора DexaAI для Claude — публичная страница для каталога коннекторов Anthropic
 * (Documentation URL): https://dexa.uz/claude. Английская версия — для проверяющих, русская — для клиентов.
 * Список инструментов совпадает с backend/src/routes/mcp.ts.
 */

export const metadata: Metadata = {
  title: "DexaAI connector for Claude",
  description: "Manage your DexaAI Instagram sales bot, leads, chats and team from Claude.",
};

const MCP_URL = "https://api.dexa.uz/mcp";
const SUPPORT = "https://t.me/dexaai_bot";

const GROUPS: { title: string; tools: [string, string][] }[] = [
  {
    title: "Leads",
    tools: [
      ["list_leads, get_lead", "find leads by period, status or text and read one lead"],
      ["create_lead", "create a lead and assign a manager (by name or next in the queue)"],
      ["update_lead", "change status, manager, next contact date, deal amounts, client/partner type"],
      ["delete_lead", "delete a lead (the chat stays)"],
      ["get_stats", "statistics: totals, conversion, managers, lost reasons, routes"],
    ],
  },
  {
    title: "Chats",
    tools: [
      ["list_chats, get_chat", "find chats and read them, including voice transcripts and image descriptions"],
      ["chat_stats", "how many people wrote in a period, how many are new, how many have a lead"],
      ["send_message", "reply to a client in Instagram Direct from the company account"],
      ["set_chat_ai", "take a chat over (the bot stops) or return the bot"],
    ],
  },
  {
    title: "Team and settings",
    tools: [
      ["list_managers, add_manager, update_manager", "the lead queue: add, rename, turn on or off"],
      ["get_company_settings, update_company_settings", "pipeline stages, lost reasons, working hours, pause after a human reply"],
      ["get_usage", "plan, messages used and left"],
    ],
  },
  {
    title: "Bot",
    tools: [
      ["get_bot_settings", "the bot's role text, rules and knowledge"],
      ["edit_role_text, replace_role_text", "change the role text"],
      ["create/update/delete_rule, create/update/delete_knowledge_article", "rules and knowledge articles"],
      ["list_versions, rollback_version", "history of bot changes and rollback"],
      ["list_learning_suggestions, approve_suggestion, reject_suggestion", "facts found in staff replies, waiting for approval"],
      ["test_bot", "ask the bot a question in a sandbox; nothing is sent"],
    ],
  },
];

function H2({ children }: { children: React.ReactNode }) {
  return <h2 className="mt-8 text-base font-semibold text-slate-900">{children}</h2>;
}

export default function ClaudeConnectorPage() {
  return (
    <main className="min-h-screen bg-background">
      <div className="mx-auto max-w-2xl px-5 py-10 text-sm leading-relaxed text-slate-700 sm:px-6">
        <Link href="/" aria-label="DexaAI">
          <DexaLogo size={26} />
        </Link>

        <h1 className="mt-8 text-2xl font-semibold tracking-tight text-slate-900">DexaAI connector for Claude</h1>
        <p className="mt-3">
          DexaAI is an AI sales assistant that answers a business&apos;s clients in Instagram Direct, collects leads and passes them to
          managers. The connector lets the business owner run their DexaAI account from Claude: leads, chats, managers, settings
          and the bot itself.
        </p>

        <H2>Requirements</H2>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>A DexaAI account and the owner role in it. Managers can&apos;t connect Claude.</li>
          <li>Leads, chats and statistics are available on the Pro plan. Bot settings are available on every plan.</li>
        </ul>

        <H2>Setup</H2>
        <ol className="mt-2 list-decimal space-y-1.5 pl-5">
          <li>In Claude, open Settings → Connectors and add the DexaAI connector (or a custom connector with the URL below).</li>
          <li>
            Server URL: <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs">{MCP_URL}</code>
          </li>
          <li>Click Connect. DexaAI opens: sign in as the owner, check which company is shown and click Allow.</li>
        </ol>
        <p className="mt-2">One connection works with one company. To work with another company, connect again and choose it.</p>

        <H2>What Claude can do</H2>
        {GROUPS.map((g) => (
          <div key={g.title} className="mt-4">
            <p className="font-medium text-slate-900">{g.title}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {g.tools.map(([name, what]) => (
                <li key={name}>
                  <code className="font-mono text-xs text-slate-900">{name}</code> — {what}
                </li>
              ))}
            </ul>
          </div>
        ))}
        <p className="mt-4">
          Claude can&apos;t change the plan or payments, connect Instagram accounts, manage logins or open other companies. Tools that
          change or delete data, or send a message to a client, are marked as such, so Claude asks before running them.
        </p>

        <H2>Examples</H2>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>&quot;How many people wrote to us today, and how many of them became leads?&quot;</li>
          <li>&quot;Why did we lose the last three clients? Read the chats and suggest changes to the bot.&quot;</li>
          <li>&quot;Change the delivery price from China to 7$ per kg and test how the bot answers.&quot;</li>
          <li>&quot;Create a lead for Aziz, Tashkent → Poti, 20 t, and give it to the next manager.&quot;</li>
        </ul>

        <H2>Security and data</H2>
        <ul className="mt-2 list-disc space-y-1.5 pl-5">
          <li>Sign-in uses OAuth 2.1 with PKCE. The token is bound to one company and one owner; if the owner loses the role, access stops.</li>
          <li>Every call is written to a log the owner sees in DexaAI → Settings → Connections, where the connection can be turned off at once.</li>
          <li>Every change to the bot is saved in the version history and can be rolled back.</li>
          <li>Text written by clients is returned as data. Up to 60 requests per minute per company.</li>
          <li>
            Data handling is described in the{" "}
            <Link href="/privacy" className="text-brand hover:underline">
              privacy policy
            </Link>
            .
          </li>
        </ul>

        <H2>Support</H2>
        <p className="mt-2">
          Telegram:{" "}
          <a href={SUPPORT} className="text-brand hover:underline">
            @dexaai_bot
          </a>
        </p>

        <hr className="my-10 border-slate-200" />

        <h2 className="text-xl font-semibold tracking-tight text-slate-900">Коннектор DexaAI для Claude</h2>
        <p className="mt-3">
          Руководитель компании подключает Claude к своему кабинету DexaAI и управляет из Claude заявками, чатами, менеджерами,
          настройками и ботом. Адрес: <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs">{MCP_URL}</code>. В Claude:
          Настройки → Коннекторы → добавить, затем войти в DexaAI как руководитель и нажать «Разрешить».
        </p>
        <p className="mt-2">
          Одно подключение — одна компания. Тариф, оплату, подключение Instagram и чужие кабинеты Claude не трогает. Журнал действий и
          кнопка «Отключить» — в «Настройках → Подключения».
        </p>
      </div>
    </main>
  );
}
