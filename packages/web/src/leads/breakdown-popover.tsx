import * as Popover from "@radix-ui/react-popover";
import type { Factor } from "@willy/shared";
import { twoDecimals } from "../format";
import { Button } from "../ui/button";

/** The "score" button and the factors behind the score, each with its reason. */
export function BreakdownPopover({ score, factors }: { score: number | null; factors: Factor[] }) {
  const keyed = factors.map((f, i) => ({ id: `${f.name}-${i}`, f }));
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button size="sm" variant="ghost">
          {score === null ? "score" : `score ${score}`}
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          className="z-30 max-w-sm rounded-md bg-overlay p-4 text-label text-ink shadow-float"
        >
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {keyed.map(({ id, f }) => (
              <li key={id}>
                <span className="font-semibold">{f.name}</span>{" "}
                <span className="font-mono text-ink-muted">{twoDecimals(f.value)}</span>: {f.reason}
              </li>
            ))}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
