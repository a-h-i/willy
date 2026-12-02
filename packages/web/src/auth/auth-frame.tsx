import type { ReactNode } from "react";
import { Card } from "../ui/card";
import { LogoTile } from "../ui/logo-tile";

/** The one-column page Sign in and Set up share: wordmark, a raised card and a note under it. */
export function AuthFrame({
  title,
  below,
  children,
}: {
  title: string;
  below?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="grid min-h-dvh place-items-center bg-surface p-6 font-sans text-ink max-[480px]:p-4">
      <div className="flex w-full max-w-[400px] flex-col gap-8">
        <div className="flex items-center gap-3">
          <LogoTile />
          <span className="text-title font-bold tracking-[-0.02em]">willy</span>
        </div>
        <Card className="flex flex-col gap-6">
          <h1 className="m-0 text-title">{title}</h1>
          {children}
        </Card>
        {below}
      </div>
    </main>
  );
}
