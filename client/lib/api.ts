// All calls to the Express API live here, so components never build URLs themselves.

// Mirrors answerSchema in server/src/rag/answerSchema.js. Keep the two in sync.
export type Source = { doc: string; page: number | null };
export type Confidence = "high" | "medium" | "low";
export type ChatResponse = { answer: string; sources: Source[]; confidence: Confidence };
export type DocumentInfo = { filename: string; pages: number; chunks: number };
export type IngestResponse = DocumentInfo & { conversationId: string };

// One row of the sidebar, from GET /api/conversations.
export type ConversationSummary = {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  documentCount: number;
};

export function listConversations(): Promise<ConversationSummary[]> {
  return request<ConversationSummary[]>("/api/conversations", { method: "GET" });
}

/** Deletes the chat and everything in it: messages, uploaded files and their chunks. */
export async function deleteConversation(id: string): Promise<void> {
  await request<null>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

// A saved message, as returned by GET /api/conversations/:id.
export type StoredMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  sources: Source[];
  confidence: Confidence | null;
  createdAt: string;
};
export type Conversation = {
  id: string;
  createdAt: string;
  documents: DocumentInfo[];
  messages: StoredMessage[];
};

/** Load a saved conversation. Resolves to null if it no longer exists. */
export async function getConversation(id: string): Promise<Conversation | null> {
  try {
    return await request<Conversation>(`/api/conversations/${encodeURIComponent(id)}`, { method: "GET" });
  } catch (err) {
    if ((err as Error).message.startsWith("Conversation not found")) return null;
    throw err;
  }
}

function apiUrl(path: string): string {
  const base = process.env.NEXT_PUBLIC_API_URL;
  if (!base) {
    throw new Error("NEXT_PUBLIC_API_URL is not set. Add it to client/.env.local and restart.");
  }
  return `${base.replace(/\/$/, "")}${path}`;
}

/**
 * An error from the server. `retryAfter` (seconds) is set when the server asked the visitor
 * to slow down (HTTP 429), or said it is out of capacity for today (503).
 */
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

// Turn a failed response into an ApiError, using the { error, retryAfter } the server sends.
async function toApiError(res: Response): Promise<ApiError> {
  const body = await res.json().catch(() => null);
  const retryAfter = Number(body?.retryAfter ?? res.headers.get("Retry-After")) || undefined;
  return new ApiError(body?.error ?? `Request failed (HTTP ${res.status}).`, res.status, retryAfter);
}

// The server always answers errors as { error: "..." }; surface that message.
async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiUrl(path), init);
  } catch {
    throw new Error("Cannot reach the server. Is it running on " + process.env.NEXT_PUBLIC_API_URL + "?");
  }

  if (!res.ok) throw await toApiError(res);
  return (await res.json().catch(() => null)) as T;
}

export function askQuestion(question: string): Promise<ChatResponse> {
  return request<ChatResponse>("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

type StreamHandlers = {
  conversationId?: string | null; // omit to start a new conversation
  onConversation?: (conversationId: string) => void; // which conversation this answer belongs to
  onToken: (text: string) => void; // live preview of the answer text
  onResult: (result: ChatResponse) => void; // the validated final answer, sources and confidence
  signal?: AbortSignal;
};

/**
 * POST /api/chat/stream and read the Server-Sent Events as they arrive.
 * EventSource only supports GET, so this reads the response body stream with fetch instead.
 * Resolves when the server sends "done"; rejects on an "error" event or a failed request.
 * Aborting `signal` closes the connection, and the server then stops generating.
 */
export async function streamQuestion(
  question: string,
  { conversationId, onConversation, onToken, onResult, signal }: StreamHandlers,
) {
  let res: Response;
  try {
    res = await fetch(apiUrl("/api/chat/stream"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, ...(conversationId && { conversationId }) }),
      signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new Error("Cannot reach the server. Is it running on " + process.env.NEXT_PUBLIC_API_URL + "?");
  }

  // Errors before streaming starts (e.g. validation) are normal JSON responses.
  if (!res.ok || !res.body) throw await toApiError(res);

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;

      // SSE messages end with a blank line. Keep any incomplete message in the buffer.
      const messages = buffer.split("\n\n");
      buffer = messages.pop() ?? "";

      for (const message of messages) {
        const event = message.match(/^event: (.*)$/m)?.[1];
        const data = message.match(/^data: (.*)$/m)?.[1];
        if (!event || data === undefined) continue;
        const payload = JSON.parse(data);

        if (event === "conversation") onConversation?.(payload.conversationId);
        else if (event === "token") onToken(payload.text);
        else if (event === "result") onResult(payload);
        else if (event === "error") throw new Error(payload.error);
        else if (event === "done") return;
      }
    }
    throw new Error("The connection closed before the answer was complete.");
  } finally {
    reader.cancel().catch(() => {}); // release the connection however we leave the loop
  }
}

/** Upload a document (PDF, .docx, .txt, .md or .csv) into a chat. Without a conversationId the server starts a new chat for it. */
export function uploadDocument(file: File, conversationId?: string | null): Promise<IngestResponse> {
  const form = new FormData();
  if (conversationId) form.append("conversationId", conversationId);
  form.append("file", file); // field name must match upload.single("file") on the server
  return request<IngestResponse>("/api/ingest", { method: "POST", body: form });
}
