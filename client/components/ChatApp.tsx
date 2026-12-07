"use client";

import { useCallback, useEffect, useState } from "react";
import {
  deleteConversation,
  getConversation,
  listConversations,
  type ConversationSummary,
  type DocumentInfo,
  type IngestResponse,
} from "@/lib/api";
import { Chat, fromStored, type Message } from "./Chat";
import { Sidebar } from "./Sidebar";
import { UploadButton } from "./UploadButton";

// The open chat's id is kept in localStorage, so a refresh reopens it.
// Everything else (messages, documents) lives on the server.
const STORAGE_KEY = "support-copilot:conversationId";

type OpenChat = {
  conversationId: string | null; // null = new chat, not created on the server yet
  initialMessages: Message[];
  documents: DocumentInfo[];
  // Bumped whenever a *different* chat is opened. Used as React `key`, so the chat view
  // starts fresh. Not bumped when the open chat merely gets its id (first question/upload).
  version: number;
};

const EMPTY_CHAT = { conversationId: null, initialMessages: [], documents: [] };

export function ChatApp() {
  const [open, setOpen] = useState<OpenChat>({ ...EMPTY_CHAT, version: 0 });
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refreshList = useCallback(async () => {
    try {
      setConversations(await listConversations());
    } catch (err) {
      setError(`Couldn't load your chats: ${(err as Error).message}`);
    }
  }, []);

  const newChat = useCallback(() => {
    setOpen((o) => ({ ...EMPTY_CHAT, version: o.version + 1 }));
    localStorage.removeItem(STORAGE_KEY);
  }, []);

  const openChat = useCallback(
    async (id: string) => {
      try {
        const chat = await getConversation(id);
        if (!chat) {
          newChat(); // deleted, or never existed
          return;
        }
        setOpen((o) => ({
          conversationId: chat.id,
          initialMessages: chat.messages.map(fromStored),
          documents: chat.documents,
          version: o.version + 1,
        }));
        localStorage.setItem(STORAGE_KEY, chat.id);
        setError(null);
      } catch (err) {
        setError(`Couldn't open that chat: ${(err as Error).message}`);
      }
    },
    [newChat],
  );

  // First load: the chat list, and the chat that was open before the refresh.
  // State is only set after the requests finish (and not at all if the page was left meanwhile).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const savedId = localStorage.getItem(STORAGE_KEY);
      const [list, chat] = await Promise.all([
        listConversations().catch((err: Error) => err),
        savedId ? getConversation(savedId).catch(() => null) : null,
      ]);
      if (cancelled) return;

      if (list instanceof Error) setError(`Couldn't load your chats: ${list.message}`);
      else setConversations(list);

      if (chat) {
        setOpen({ conversationId: chat.id, initialMessages: chat.messages.map(fromStored), documents: chat.documents, version: 1 });
      } else if (savedId) {
        localStorage.removeItem(STORAGE_KEY); // that chat no longer exists
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The open (new) chat was just created on the server by its first question or upload.
  function adoptId(id: string) {
    setOpen((o) => (o.conversationId === id ? o : { ...o, conversationId: id }));
    localStorage.setItem(STORAGE_KEY, id);
  }

  function handleUploaded(result: IngestResponse) {
    adoptId(result.conversationId);
    const { filename, pages, chunks } = result;
    setOpen((o) => ({
      ...o,
      documents: [...o.documents.filter((d) => d.filename !== filename), { filename, pages, chunks }],
    }));
    refreshList();
  }

  async function handleDelete(chat: ConversationSummary) {
    const ok = window.confirm(
      `Delete "${chat.title}"?\n\nIts messages and uploaded files will be removed permanently.`,
    );
    if (!ok) return;
    try {
      await deleteConversation(chat.id);
      if (chat.id === open.conversationId) newChat();
      await refreshList();
    } catch (err) {
      setError(`Couldn't delete the chat: ${(err as Error).message}`);
    }
  }

  return (
    <div className="flex h-dvh">
      <Sidebar
        conversations={conversations}
        activeId={open.conversationId}
        onSelect={openChat}
        onNewChat={newChat}
        onDelete={handleDelete}
      />

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <div className="mx-auto flex max-w-3xl items-start justify-between gap-4">
            <div>
              <h1 className="text-lg font-semibold">Support Copilot</h1>
              <p className="text-xs text-zinc-500">Answers from this chat&apos;s documents, with sources.</p>
            </div>
            <div className="flex items-start gap-2">
              {/* The sidebar is hidden on small screens; keep "New chat" reachable there. */}
              <button
                type="button"
                onClick={newChat}
                className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm md:hidden dark:border-zinc-700"
              >
                New chat
              </button>
              <UploadButton key={open.version} conversationId={open.conversationId} onUploaded={handleUploaded} />
            </div>
          </div>
        </header>

        {error && (
          <p role="alert" className="border-b border-red-200 bg-red-50 px-4 py-2 text-center text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </p>
        )}

        {loading ? (
          <p className="mt-16 text-center text-sm text-zinc-500">Loading your chats…</p>
        ) : (
          <Chat
            key={open.version}
            conversationId={open.conversationId}
            initialMessages={open.initialMessages}
            documents={open.documents}
            onConversationCreated={(id) => {
              adoptId(id);
              refreshList();
            }}
            onTurnComplete={refreshList}
          />
        )}
      </main>
    </div>
  );
}
