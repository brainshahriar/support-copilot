"use client";

import { useEffect, useRef, useState } from "react";
import { getConversation, streamQuestion, type Confidence, type Source, type StoredMessage } from "@/lib/api";
import { ConfidenceBadge } from "./ConfidenceBadge";
import { SourceChips } from "./SourceChips";

type Message =
  | { id: string; role: "user"; content: string }
  | {
      id: string;
      role: "assistant";
      content: string;
      sources: Source[];
      confidence?: Confidence;
      status: AnswerStatus;
    }
  | { id: string; role: "error"; content: string };

type AnswerStatus = "streaming" | "done" | "stopped";

// The current conversation's id is kept in localStorage, so a refresh continues the same chat.
// The messages themselves live in Postgres (the server); the browser only remembers which chat.
const STORAGE_KEY = "support-copilot:conversationId";

function fromStored(msg: StoredMessage): Message {
  return msg.role === "user"
    ? { id: msg.id, role: "user", content: msg.content }
    : {
        id: msg.id,
        role: "assistant",
        content: msg.content,
        sources: msg.sources,
        confidence: msg.confidence ?? undefined,
        status: "done",
      };
}

export function Chat() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(true);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // On first load, restore the previous conversation (if any) from the server.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const savedId = localStorage.getItem(STORAGE_KEY);
      try {
        const saved = savedId ? await getConversation(savedId) : null;
        if (cancelled) return;
        if (saved) {
          setConversationId(saved.id);
          setMessages(saved.messages.map(fromStored));
        } else if (savedId) {
          localStorage.removeItem(STORAGE_KEY); // it no longer exists on the server
        }
      } catch (err) {
        if (!cancelled) {
          setMessages([
            { id: crypto.randomUUID(), role: "error", content: `Couldn't load your previous chat: ${(err as Error).message}` },
          ]);
        }
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function rememberConversation(id: string) {
    setConversationId(id);
    localStorage.setItem(STORAGE_KEY, id);
  }

  // Start over: the next question creates a new conversation on the server.
  function newChat() {
    abortRef.current?.abort();
    setMessages([]);
    setConversationId(null);
    localStorage.removeItem(STORAGE_KEY);
  }

  // Keep the newest text in view while it streams in.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Leaving the page cancels an answer in progress (the server then stops generating).
  useEffect(() => () => abortRef.current?.abort(), []);

  // Update one assistant message in place.
  function updateAnswer(id: string, change: (msg: Extract<Message, { role: "assistant" }>) => Partial<Message>) {
    setMessages((all) =>
      all.map((msg) => (msg.id === id && msg.role === "assistant" ? ({ ...msg, ...change(msg) } as Message) : msg)),
    );
  }

  async function send() {
    const question = input.trim();
    if (!question || loading) return;

    const answerId = crypto.randomUUID();
    setMessages((m) => [
      ...m,
      { id: crypto.randomUUID(), role: "user", content: question },
      { id: answerId, role: "assistant", content: "", sources: [], status: "streaming" },
    ]);
    setInput("");
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      await streamQuestion(question, {
        signal: controller.signal,
        conversationId,
        onConversation: rememberConversation,
        onToken: (text) => updateAnswer(answerId, (msg) => ({ content: msg.content + text })),
        // The validated result is the source of truth: it replaces the streamed preview.
        onResult: ({ answer, sources, confidence }) =>
          updateAnswer(answerId, () => ({ content: answer, sources, confidence })),
      });
      updateAnswer(answerId, () => ({ status: "done" }));
    } catch (err) {
      if (controller.signal.aborted) {
        updateAnswer(answerId, () => ({ status: "stopped" }));
      } else {
        // Drop an empty answer bubble, keep any partial text, then show the error.
        setMessages((all) => [
          ...all.filter((msg) => !(msg.id === answerId && msg.content === "")),
          { id: crypto.randomUUID(), role: "error", content: (err as Error).message },
        ]);
        updateAnswer(answerId, () => ({ status: "stopped" }));
      }
    } finally {
      abortRef.current = null;
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Message list */}
      <div className="flex-1 overflow-y-auto px-4 py-6" aria-live="polite" aria-busy={loading}>
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length > 0 && (
            <div className="-mt-2 flex justify-end">
              <button
                type="button"
                onClick={newChat}
                className="rounded-md px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                + New chat
              </button>
            </div>
          )}

          {messages.length === 0 && (
            <p className="mt-16 text-center text-sm text-zinc-500">
              {restoring
                ? "Loading your previous chat…"
                : "Upload a PDF, then ask a question about it. Follow-up questions remember the conversation."}
            </p>
          )}

          {messages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} />
          ))}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Input */}
      <form
        className="border-t border-zinc-200 px-4 py-3 dark:border-zinc-800"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <div className="mx-auto flex max-w-3xl items-end gap-2">
          <label htmlFor="question" className="sr-only">
            Your question
          </label>
          <textarea
            id="question"
            rows={1}
            value={input}
            maxLength={2000}
            placeholder="Ask a question about your documents…"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              // Enter sends, Shift+Enter adds a new line.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
            className="max-h-40 min-h-10 flex-1 resize-none rounded-md border border-zinc-300 bg-transparent px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-zinc-400 dark:border-zinc-700"
          />
          {loading ? (
            <button
              type="button"
              onClick={() => abortRef.current?.abort()}
              className="h-10 rounded-md border border-zinc-300 px-4 text-sm font-medium hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!input.trim()}
              className="h-10 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              Send
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function MessageBubble({ message }: { message: Message }) {
  if (message.role === "user") {
    return (
      <div className="max-w-[85%] self-end whitespace-pre-wrap rounded-2xl bg-zinc-900 px-4 py-2.5 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">
        {message.content}
      </div>
    );
  }

  if (message.role === "error") {
    return (
      <div
        role="alert"
        className="max-w-[85%] self-start rounded-2xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
      >
        {message.content}
      </div>
    );
  }

  const waitingForFirstToken = message.status === "streaming" && message.content === "";

  return (
    <div className="max-w-[85%] self-start">
      <div className="whitespace-pre-wrap rounded-2xl bg-zinc-100 px-4 py-2.5 text-sm dark:bg-zinc-900">
        {waitingForFirstToken ? (
          <span className="text-zinc-500">Thinking…</span>
        ) : (
          <>
            {message.content}
            {message.status === "streaming" && (
              <span aria-hidden className="ml-0.5 inline-block animate-pulse">
                ▍
              </span>
            )}
          </>
        )}
      </div>
      {message.status === "stopped" && message.content && (
        <p className="mt-1 text-xs text-zinc-500">Stopped.</p>
      )}
      {/* Confidence and citations appear once the validated result has arrived.
          A declined answer ("I don't know…") has no sources, so it shows neither. */}
      {message.sources.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {message.confidence && <ConfidenceBadge level={message.confidence} />}
          <SourceChips sources={message.sources} />
        </div>
      )}
    </div>
  );
}
