"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, streamQuestion, type Confidence, type DocumentInfo, type Source, type StoredMessage } from "@/lib/api";
import { ConfidenceBadge } from "./ConfidenceBadge";
import { SourceChips } from "./SourceChips";

export type Message =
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

/** Convert a message saved on the server into what the chat displays. */
export function fromStored(msg: StoredMessage): Message {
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

type ChatProps = {
  conversationId: string | null; // null = a new chat, not created on the server yet
  initialMessages: Message[];
  documents: DocumentInfo[]; // files uploaded into this chat
  onConversationCreated: (id: string) => void; // the first question created the chat
  onTurnComplete: () => void; // an answer was saved (refresh the sidebar)
};

// One conversation: its messages and the question box. Which conversation is open,
// and loading/saving it, is handled by ChatApp. Remounted (via `key`) when switching chats.
export function Chat({ conversationId, initialMessages, documents, onConversationCreated, onTurnComplete }: ChatProps) {
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  // Set when the server says "too many requests": seconds left until the visitor may ask again.
  const [cooldown, setCooldown] = useState<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Keep the newest text in view while it streams in.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Count the cooldown down, one second at a time.
  const cooling = cooldown !== null;
  useEffect(() => {
    if (!cooling) return;
    const timer = setInterval(() => setCooldown((s) => (s === null || s <= 1 ? null : s - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooling]);

  // Leaving the chat (switching, new chat, closing the page) cancels an answer in progress.
  useEffect(() => () => abortRef.current?.abort(), []);

  // Update one assistant message in place.
  function updateAnswer(id: string, change: (msg: Extract<Message, { role: "assistant" }>) => Partial<Message>) {
    setMessages((all) =>
      all.map((msg) => (msg.id === id && msg.role === "assistant" ? ({ ...msg, ...change(msg) } as Message) : msg)),
    );
  }

  async function send() {
    const question = input.trim();
    if (!question || loading || cooling) return;

    const questionId = crypto.randomUUID();
    const answerId = crypto.randomUUID();
    setMessages((m) => [
      ...m,
      { id: questionId, role: "user", content: question },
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
        onConversation: (id) => {
          if (id !== conversationId) onConversationCreated(id);
        },
        onToken: (text) => updateAnswer(answerId, (msg) => ({ content: msg.content + text })),
        // The validated result is the source of truth: it replaces the streamed preview.
        onResult: ({ answer, sources, confidence }) =>
          updateAnswer(answerId, () => ({ content: answer, sources, confidence })),
      });
      updateAnswer(answerId, () => ({ status: "done" }));
      onTurnComplete();
    } catch (err) {
      if (controller.signal.aborted) {
        updateAnswer(answerId, () => ({ status: "stopped" }));
      } else if (err instanceof ApiError && err.status === 429 && err.retryAfter && err.retryAfter <= 300) {
        // Slow down: not an error in the chat. Take the question back into the box and wait.
        setMessages((all) => all.filter((msg) => msg.id !== questionId && msg.id !== answerId));
        setInput(question);
        setCooldown(err.retryAfter);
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
      {/* Documents this chat can search */}
      {documents.length > 0 && (
        <div className="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
          <ul className="mx-auto flex max-w-3xl flex-wrap items-center gap-1.5 text-xs" aria-label="Documents in this chat">
            <li className="text-zinc-500">Searching:</li>
            {documents.map((d) => (
              <li
                key={d.filename}
                title={`${d.filename}: ${d.chunks} chunks`}
                className="max-w-64 truncate rounded-md bg-zinc-100 px-2 py-0.5 text-zinc-700 dark:bg-zinc-900 dark:text-zinc-300"
              >
                {d.filename.toLowerCase().endsWith(".csv") ? "📊" : "📄"} {d.filename}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Message list */}
      <div className="flex-1 overflow-y-auto px-4 py-6" aria-live="polite" aria-busy={loading}>
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length === 0 && (
            <p className="mt-16 text-center text-sm text-zinc-500">
              {documents.length === 0
                ? "Upload a file (PDF, Word, text, Markdown or CSV) to this chat, then ask about it. Each chat only searches its own documents."
                : "Ask a question about the documents above. Follow-up questions remember the conversation."}
            </p>
          )}

          {messages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} />
          ))}
          <div ref={bottomRef} />
        </div>
      </div>

      {/* Rate limit notice */}
      {cooling && (
        <p role="status" className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-center text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-300">
          You&apos;re asking questions too quickly. You can ask again in {cooldown}s. Your question is saved in the box.
        </p>
      )}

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
              disabled={!input.trim() || cooling}
              className="h-10 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
            >
              {cooling ? `Wait ${cooldown}s` : "Send"}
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
