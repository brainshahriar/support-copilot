import type { Confidence } from "@/lib/api";

const STYLES: Record<Confidence, { label: string; hint: string; className: string }> = {
  high: {
    label: "High confidence",
    hint: "The documents state this directly.",
    className: "border-green-300 bg-green-50 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-300",
  },
  medium: {
    label: "Medium confidence",
    hint: "Combined or interpreted from several passages. Worth checking the sources.",
    className: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300",
  },
  low: {
    label: "Low confidence",
    hint: "The documents only partly answer this. Check the sources.",
    className: "border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-300",
  },
};

// The model's own rating of how well the documents support its answer.
export function ConfidenceBadge({ level }: { level: Confidence }) {
  const { label, hint, className } = STYLES[level];
  return (
    <span title={hint} className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${className}`}>
      {label}
    </span>
  );
}
