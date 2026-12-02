import { isHttpUrl } from "../format";

/** A link that opens in a new tab; anything but an http(s) URL renders as plain text. */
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
    <a href={href} aria-label={label} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}
