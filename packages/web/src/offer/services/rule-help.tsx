import * as Collapsible from "@radix-ui/react-collapsible";
import { RULE_FIELDS } from "@willy/shared/cel";
import { Button } from "../../ui/button";
import { EXAMPLE_FACT, EXAMPLE_SIGNAL } from "./rule-fields";

/** The collapsible "How rules work" help: missing facts, signal rules, examples, the field list and the industry keys. */
export function RuleHelp({ industries }: { industries: ReadonlySet<string> | undefined }) {
  return (
    <Collapsible.Root className="flex flex-col gap-3">
      <Collapsible.Trigger asChild>
        <Button size="sm" className="self-start">
          How rules work
        </Button>
      </Collapsible.Trigger>
      <Collapsible.Content className="collapse-content overflow-hidden">
        <aside className="flex flex-col gap-3 rounded-[var(--field-radius,var(--radius-md))] bg-sunken p-4 text-caption text-ink-muted">
          <p className="m-0">
            A comparison on a missing company fact is false, and so is its negation. Only an{" "}
            <code className="font-mono">||</code> that is true anyway, or{" "}
            <code className="font-mono">!has(company.teamSize)</code>, matches a missing fact; use{" "}
            <code className="font-mono">!has(...)</code> to target an unknown size.
          </p>
          <p className="m-0">
            A signal rule is a filter over one signal <code className="font-mono">s</code> plus a
            test: it exists, it is missing (needs the named steps to have run), or at least n
            signals match.
          </p>
          <p className="m-0">
            A <code className="font-mono">cloud_host</code> signal says where the website is served
            from, not where the company keeps its data: a shop on a site builder shows the builder's
            cloud.
          </p>
          <p className="m-0 break-words">
            Fact: <code className="font-mono">{EXAMPLE_FACT.expr}</code>
            <br />
            Unknown size: <code className="font-mono">!has(company.teamSize)</code>
            <br />
            Signal filter: <code className="font-mono">{EXAMPLE_SIGNAL.filter}</code>
            <br />
            Title regex:{" "}
            <code className="font-mono">
              {'s.value.title.lowerAscii().matches("devops|platform engineer")'}
            </code>
          </p>
          <p className="m-0">
            <code className="font-mono">matches()</code> takes a regular expression. Inline flags
            such as <code className="font-mono">(?i)</code> are not supported: lower-case the text
            with <code className="font-mono">lowerAscii()</code> and write the pattern in lower
            case.
          </p>
          <h4 className="m-0 text-label text-ink">Fields</h4>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {[...RULE_FIELDS.company, ...RULE_FIELDS.signal].map((f) => (
              <li key={f.name}>
                <code className="font-mono">{f.name}</code> {f.type}
              </li>
            ))}
          </ul>
          <h4 className="m-0 text-label text-ink">Industry keys</h4>
          <p className="m-0">
            Test a tag with <code className="font-mono">{'"key" in company.industries'}</code>.
          </p>
          <ul className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
            {[...(industries ?? [])].sort().map((key) => (
              <li key={key}>
                <code className="font-mono">{key}</code>
              </li>
            ))}
          </ul>
        </aside>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
