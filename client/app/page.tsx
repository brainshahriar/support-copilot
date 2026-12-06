import { Chat } from "@/components/Chat";
import { UploadButton } from "@/components/UploadButton";

export default function Home() {
  return (
    <main className="flex h-dvh flex-col">
      <header className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div className="mx-auto flex max-w-3xl items-start justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold">Support Copilot</h1>
            <p className="text-xs text-zinc-500">Answers from your documents, with sources.</p>
          </div>
          <UploadButton />
        </div>
      </header>
      <Chat />
    </main>
  );
}
