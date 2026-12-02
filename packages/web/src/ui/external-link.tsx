import { ArrowUpRight } from "lucide-react";
import { isHttpUrl } from "../format";

/** An underlined link with an up-right arrow that opens in a new tab; anything but an http(s) URL renders as plain text. */
export function ExternalLink({
  href,
  label,
  children,
}: {
  href: string;
  label?: string;
  children: string;
}) {
  if (!isHttpUrl(href)) return <>{children}</>;
  return (
    <a
      href={href}
      aria-label={label}
      target="_blank"
      rel="noopener noreferrer"
      className="underline decoration-1 underline-offset-2 hover:decoration-2"
    >
      {children}
      <ArrowUpRight aria-hidden className="ml-0.5 inline size-[0.9em] align-[-0.1em]" />
    </a>
  );
}
