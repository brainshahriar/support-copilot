"use client";

import { useRef, useState } from "react";
import { uploadDocument, type IngestResponse } from "@/lib/api";

// Keep in sync with SUPPORTED_TYPES in server/src/rag/loaders.js.
const ACCEPTED_FILE_TYPES = ".pdf,.docx,.txt,.md,.csv";

type Status =
  | { kind: "idle" }
  | { kind: "uploading"; filename: string }
  | { kind: "done"; message: string }
  | { kind: "error"; message: string };

type UploadButtonProps = {
  conversationId: string | null; // upload into this chat; null = the server starts a new chat
  onUploaded: (result: IngestResponse) => void;
};

// File picker that sends a document to POST /api/ingest (into the open chat) and reports the result.
export function UploadButton({ conversationId, onUploaded }: UploadButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  async function handleFile(file: File) {
    setStatus({ kind: "uploading", filename: file.name });
    try {
      const result = await uploadDocument(file, conversationId);
      onUploaded(result);
      setStatus({
        kind: "done",
        message: `Added ${result.filename} to this chat (${result.chunks} chunks).`,
      });
    } catch (err) {
      setStatus({ kind: "error", message: (err as Error).message });
    } finally {
      // Reset so picking the same file again still triggers onChange.
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  const uploading = status.kind === "uploading";

  return (
    <div className="flex flex-col items-end gap-1">
      {/* The real file input is visually hidden but stays inside the label,
          so it remains keyboard-focusable and the label shows its focus ring. */}
      <label
        className={`cursor-pointer rounded-md border border-zinc-300 px-3 py-1.5 text-sm font-medium hover:bg-zinc-100 focus-within:ring-2 focus-within:ring-zinc-400 dark:border-zinc-700 dark:hover:bg-zinc-800 ${
          uploading ? "pointer-events-none opacity-50" : ""
        }`}
      >
        {uploading ? "Uploading…" : "Upload file"}
        <input
          ref={inputRef}
          type="file"
          accept={ACCEPTED_FILE_TYPES}
          title="PDF, Word (.docx), text, Markdown or CSV, up to 10 MB"
          className="sr-only"
          disabled={uploading}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleFile(file);
          }}
        />
      </label>

      <p role="status" aria-live="polite" className="min-h-4 text-xs">
        {status.kind === "uploading" && (
          <span className="text-zinc-500">Processing {status.filename}… (large files can take a minute)</span>
        )}
        {status.kind === "done" && <span className="text-green-700 dark:text-green-400">{status.message}</span>}
        {status.kind === "error" && <span className="text-red-600 dark:text-red-400">{status.message}</span>}
      </p>
    </div>
  );
}
