import type { Source } from "@/lib/api";

// Citations under an answer: one small chip per (document, page).
export function SourceChips({ sources }: { sources: Source[] }) {
  if (sources.length === 0) return null;

  return (
    <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Sources">
      {sources.map(({ doc, page }) => (
        <li
          key={`${doc}-${page}`}
          title={doc}
          className="max-w-full truncate rounded-full border border-zinc-300 bg-zinc-50 px-2.5 py-0.5 text-xs text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400"
        >
          {doc}
          {page != null && <span className="text-zinc-400"> · p.{page}</span>}
        </li>
      ))}
    </ul>
  );
}
