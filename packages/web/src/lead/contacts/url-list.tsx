import {
  ContactUrlInputSchema,
  type ContactUrlView,
  type ContactView,
  type UrlKind,
} from "@willy/shared";
import { Building2, Code, Link2, type LucideIcon, Plus, UserRound } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { shortDate } from "../../format";
import { Button } from "../../ui/button";
import { Dialog, DialogClose } from "../../ui/dialog";
import { ExternalLink } from "../../ui/external-link";
import { Field, Form, FormActions, FormErrors, TextInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";

const KIND_ICONS: Record<UrlKind, LucideIcon> = {
  linkedin: UserRound,
  x: UserRound,
  github: Code,
  company_site: Building2,
  other: Link2,
};

const KIND_LABELS: Record<UrlKind, string> = {
  linkedin: "LinkedIn",
  x: "X",
  github: "GitHub",
  company_site: "Company site",
  other: "Link",
};

const BADGE = "inline-flex h-6 items-center rounded-pill bg-overlay px-2 text-caption text-ink";

const NEEDS_URL = "A contact needs a URL, or tick I know this person in Edit.";

async function refusal(
  res: { status: number; json(): Promise<unknown> },
  fallback: string,
): Promise<string> {
  if (res.status !== 409) return fallback;
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error === "contact_needs_url" ? NEEDS_URL : fallback;
}

function UrlRow({
  url,
  busy,
  onRemove,
  onVerify,
}: {
  url: ContactUrlView;
  busy: boolean;
  onRemove: () => void;
  onVerify: () => void;
}) {
  const Icon = KIND_ICONS[url.kind];
  return (
    <li className="flex flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <Icon aria-hidden size={16} strokeWidth={1.75} className="shrink-0" />
        <span className="sr-only">{KIND_LABELS[url.kind]}</span>
        <span className="min-w-0 truncate font-mono text-evidence">
          <ExternalLink href={url.url}>{url.url}</ExternalLink>
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {url.sources.map((s) => (
          <span key={`${s.source}:${s.label}:${s.seenAt}`} className={BADGE}>
            {s.label} · {shortDate(s.seenAt)}
          </span>
        ))}
        {!url.verified && <span className={BADGE}>unverified</span>}
        {url.scrape === "blocked" && <span className={BADGE}>not scraped</span>}
        {!url.verified && (
          <Button
            size="sm"
            variant="pill"
            disabled={busy}
            aria-label={`Mark ${url.url} verified`}
            onClick={onVerify}
          >
            Mark verified
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          aria-label={`Remove ${url.url}`}
          onClick={onRemove}
        >
          Remove
        </Button>
      </div>
    </li>
  );
}

function AddUrl({
  contact,
  onChanged,
}: {
  contact: ContactView;
  onChanged: () => Promise<unknown>;
}) {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const problems = useProblems(["addUrls"]);

  const change = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setValue("");
      problems.clear();
    }
  };
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const url = value.trim();
    if (!ContactUrlInputSchema.safeParse(url).success) {
      return problems.fieldError("addUrls", "Enter an http(s) URL of at most 2 000 characters.");
    }
    return guarded(
      async () => {
        const res = await client.contacts[":id"].$patch({
          param: { id: contact.id },
          json: { addUrls: [url] },
        });
        if (!res.ok) return problems.reply(res, "Could not add the URL.");
        await onChanged();
        change(false);
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Dialog
      title={`Add URL to ${contact.name}`}
      open={open}
      onOpenChange={change}
      trigger={
        <Button size="sm" variant="pill">
          <Plus aria-hidden size={14} strokeWidth={1.75} />
          Add URL
        </Button>
      }
    >
      <Form onSubmit={submit} aria-label="Add URL">
        <Field label="URL" error={problems.fields.addUrls}>
          <TextInput value={value} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        <FormActions>
          <Button type="submit" variant="primary">
            Add URL
          </Button>
          <DialogClose asChild>
            <Button>Cancel</Button>
          </DialogClose>
        </FormActions>
      </Form>
    </Dialog>
  );
}

/** A contact's visible URLs with their badges, Remove and Mark verified per URL, and Add URL. */
export function UrlList({
  contact,
  onChanged,
}: {
  contact: ContactView;
  onChanged: () => Promise<unknown>;
}) {
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<string[]>([]);

  const run = (
    call: () => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
    fallback: string,
  ) =>
    guarded(
      async () => {
        setBusy(true);
        setLines([]);
        const res = await call();
        if (!res.ok) setLines([await refusal(res, fallback)]);
        await onChanged();
      },
      (msg) => setLines([msg]),
    ).finally(() => setBusy(false));

  const remove = (url: string) =>
    run(
      () =>
        client.contacts[":id"].$patch({ param: { id: contact.id }, json: { removeUrls: [url] } }),
      "Could not remove the URL.",
    );
  const verify = (url: string) =>
    run(
      () => client.contacts[":id"].urls.verify.$post({ param: { id: contact.id }, json: { url } }),
      "Could not mark the URL verified.",
    );

  return (
    <div className="flex flex-col gap-2">
      {contact.urls.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {contact.urls.map((url) => (
            <UrlRow
              key={url.url}
              url={url}
              busy={busy}
              onRemove={() => remove(url.url)}
              onVerify={() => verify(url.url)}
            />
          ))}
        </ul>
      )}
      <FormErrors lines={lines} />
      <div>
        <AddUrl contact={contact} onChanged={onChanged} />
      </div>
    </div>
  );
}
