// All calls to the Express API live here, so components never build URLs themselves.

export type Source = { doc: string; page: number | null };
export type ChatResponse = { answer: string; sources: Source[] };
export type IngestResponse = { filename: string; pages: number; chunks: number };

function apiUrl(path: string): string {
  const base = process.env.NEXT_PUBLIC_API_URL;
  if (!base) {
    throw new Error("NEXT_PUBLIC_API_URL is not set. Add it to client/.env.local and restart.");
  }
  return `${base.replace(/\/$/, "")}${path}`;
}

// The server always answers errors as { error: "..." }; surface that message.
async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiUrl(path), init);
  } catch {
    throw new Error("Cannot reach the server. Is it running on " + process.env.NEXT_PUBLIC_API_URL + "?");
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(body?.error ?? `Request failed (HTTP ${res.status}).`);
  }
  return body as T;
}

export function askQuestion(question: string): Promise<ChatResponse> {
  return request<ChatResponse>("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
}

export function uploadDocument(file: File): Promise<IngestResponse> {
  const form = new FormData();
  form.append("file", file); // field name must match upload.single("file") on the server
  return request<IngestResponse>("/api/ingest", { method: "POST", body: form });
}
