"use client";

import { useEffect, useRef, useState } from "react";
import { askQuestion, type Source } from "@/lib/api";
import { SourceChips } from "./SourceChips";

type Message =
  | { id: string; role: "user"; content: string }
  | { id: string; role: "assistant"; content: string; sources: Source[] }
  | { id: string; role: "error"; content: string };

// Messages live in React state only (browser memory): a refresh clears the chat.
// Saving history to a database comes in Step 11.
export function Chat() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  // Keep the newest message in view.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  async function send() {
    const question = input.trim();
    if (!question || loading) return;

    setMessages((m) => [...m, { id: crypto.randomUUID(), role: "user", content: question }]);
    setInput("");
    setLoading(true);

    try {
      const { answer, sources } = await askQuestion(question);
      setMessages((m) => [...m, { id: crypto.randomUUID(), role: "assistant", content: answer, sources }]);
    } catch (err) {
      setMessages((m) => [...m, { id: crypto.randomUUID(), role: "error", content: (err as Error).message }]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Message list */}
      <div className="flex-1 overflow-y-auto px-4 py-6" aria-live="polite" aria-busy={loading}>
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {messages.length === 0 && (
            <p className="mt-16 text-center text-sm text-zinc-500">
              Upload a PDF, then ask a question about it. Answers come only from your documents.
            </p>
          )}

          {messages.map((msg) => (
            <MessageBubble key={msg.id} message={msg} />
          ))}

          {loading && (
            <div className="self-start rounded-2xl bg-zinc-100 px-4 py-2.5 text-sm text-zinc-500 dark:bg-zinc-900">
              Thinking…
            </div>
          )}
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
          <button
            type="submit"
            disabled={loading || !input.trim()}
            className="h-10 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          >
            Send
          </button>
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

  return (
    <div className="max-w-[85%] self-start">
      <div className="whitespace-pre-wrap rounded-2xl bg-zinc-100 px-4 py-2.5 text-sm dark:bg-zinc-900">
        {message.content}
      </div>
      <SourceChips sources={message.sources} />
    </div>
  );
}
