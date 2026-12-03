import type { ContactView } from "@willy/shared";
import { ROLE_LABELS } from "../../format";
import { Button } from "../../ui/button";
import { UrlList } from "./url-list";

const CHIP = "inline-flex h-6 items-center rounded-pill bg-overlay px-2 text-caption text-ink";

const EMAIL_SOURCES = { user: "added by hand", assistant: "added by an assistant" } as const;

/** One contact: who they are, how to reach them, their URLs, and Edit and Hide. */
export function ContactSheet({
  contact,
  onChanged,
  onEdit,
  onHide,
}: {
  contact: ContactView;
  onChanged: () => Promise<unknown>;
  onEdit: () => void;
  onHide: () => void;
}) {
  return (
    <article aria-label={contact.name} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <h4 className="m-0 text-heading">{contact.name}</h4>
        {contact.title && <p className="m-0">{contact.title}</p>}
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {contact.roleKinds.map((role) => (
            <li key={role} className={CHIP}>
              {ROLE_LABELS[role]}
            </li>
          ))}
        </ul>
      </div>
      {contact.email && (
        <p className="m-0">
          <span className="font-mono text-evidence">{contact.email}</span>
          {contact.emailSource && (
            <span className="text-caption opacity-75"> · {EMAIL_SOURCES[contact.emailSource]}</span>
          )}
        </p>
      )}
      {contact.matchedProfiles.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap items-center gap-2 p-0">
          <li className="text-caption opacity-75">Matches</li>
          {contact.matchedProfiles.map((p) => (
            <li key={p.id} className={CHIP}>
              {p.name}
            </li>
          ))}
        </ul>
      )}
      <UrlList contact={contact} onChanged={onChanged} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="pill" aria-label={`Edit ${contact.name}`} onClick={onEdit}>
          Edit
        </Button>
        <Button size="sm" variant="danger" aria-label={`Hide ${contact.name}`} onClick={onHide}>
          Hide
        </Button>
      </div>
    </article>
  );
}
