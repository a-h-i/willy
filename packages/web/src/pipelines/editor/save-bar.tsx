import { Link } from "@tanstack/react-router";
import { AlertCircle } from "lucide-react";
import { Button, buttonClass } from "../../ui/button";
import { TextInput } from "../../ui/field";

/** The top of the editor: the name, which version this edits and makes, the problems count, Cancel and Save. */
export function SaveBar({
  name,
  onName,
  editing,
  makes,
  unsaved,
  problems,
  saving,
  pipelineId,
  onProblems,
  onSave,
}: {
  name: string;
  onName: (name: string) => void;
  editing?: number | undefined;
  makes: number;
  unsaved: boolean;
  problems: number;
  saving: boolean;
  pipelineId?: string | undefined;
  onProblems: () => void;
  onSave: () => void;
}) {
  const status = [
    editing === undefined ? "New pipeline" : `Editing version ${editing}`,
    ...(unsaved ? ["unsaved changes"] : []),
    `saving makes version ${makes}`,
    ...(editing === undefined ? [] : ["runs in flight finish on their version"]),
  ].join(" · ");
  return (
    <header className="nokey sticky top-0 z-10 flex flex-wrap items-end justify-between gap-4 bg-surface pb-2">
      <div className="flex min-w-0 flex-col gap-1">
        <label className="text-caption text-ink-muted" htmlFor="pipeline-name">
          Pipeline name
        </label>
        <TextInput
          id="pipeline-name"
          className="text-title"
          value={name}
          onChange={(e) => onName(e.target.value)}
        />
        <p className="m-0 text-caption text-ink-muted">{status}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {problems > 0 && (
          <Button variant="ghost" onClick={onProblems}>
            <AlertCircle aria-hidden size={16} className="text-danger-text" />
            {`${problems} ${problems === 1 ? "problem" : "problems"}`}
          </Button>
        )}
        {pipelineId ? (
          <Link
            to="/pipelines/$id"
            params={{ id: pipelineId }}
            search={{}}
            className={buttonClass("default")}
          >
            Cancel
          </Link>
        ) : (
          <Link to="/pipelines" className={buttonClass("default")}>
            Cancel
          </Link>
        )}
        <Button variant="primary" disabled={saving} onClick={onSave}>
          {`Save version ${makes}`}
        </Button>
      </div>
    </header>
  );
}
