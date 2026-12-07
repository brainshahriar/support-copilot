"use client";

import type { ConversationSummary } from "@/lib/api";

type SidebarProps = {
  conversations: ConversationSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNewChat: () => void;
  onDelete: (conversation: ConversationSummary) => void;
};

// Past chats, most recently active first.
export function Sidebar({ conversations, activeId, onSelect, onNewChat, onDelete }: SidebarProps) {
  return (
    <nav
      aria-label="Chats"
      className="hidden w-64 shrink-0 flex-col border-r border-zinc-200 bg-zinc-50 md:flex dark:border-zinc-800 dark:bg-zinc-950"
    >
      <div className="p-3">
        <button
          type="button"
          onClick={onNewChat}
          className="w-full rounded-md border border-zinc-300 px-3 py-2 text-left text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
        >
          + New chat
        </button>
      </div>

      <ul className="flex-1 overflow-y-auto px-2 pb-3">
        {conversations.length === 0 && <li className="px-2 py-1 text-xs text-zinc-500">No chats yet.</li>}
        {conversations.map((c) => {
          const active = c.id === activeId;
          return (
            <li key={c.id} className="group relative">
              <button
                type="button"
                onClick={() => onSelect(c.id)}
                aria-current={active ? "page" : undefined}
                title={c.title}
                className={`w-full rounded-md py-2 pl-2 pr-8 text-left text-sm ${
                  active
                    ? "bg-zinc-200 font-medium dark:bg-zinc-800"
                    : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-900"
                }`}
              >
                <span className="block truncate">{c.title}</span>
                <span className="block text-xs font-normal text-zinc-500">
                  {c.documentCount} {c.documentCount === 1 ? "doc" : "docs"} · {Math.ceil(c.messageCount / 2)}{" "}
                  {Math.ceil(c.messageCount / 2) === 1 ? "question" : "questions"}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onDelete(c)}
                aria-label={`Delete chat: ${c.title}`}
                title="Delete chat"
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1.5 text-zinc-400 opacity-0 hover:bg-zinc-200 hover:text-red-600 focus:opacity-100 group-hover:opacity-100 dark:hover:bg-zinc-800"
              >
                {/* trash icon */}
                <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
