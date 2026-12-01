import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CreateWorkerBodySchema, type WorkerInfo, type WorkerTokenCreated } from "@willy/shared";
import { type FormEvent, Fragment, useState } from "react";
import { failureLines, guarded, issueLine, uniq, unwrap } from "../api";
import { useClient } from "../client-context";

function BasePrompts({ prompts }: { prompts: WorkerInfo["prompts"] }) {
  if (prompts.length === 0) return <p className="muted">No base prompts reported</p>;
  return (
    <details>
      <summary>{`Base prompts (${prompts.length})`}</summary>
      {prompts.map((p) => (
        <div key={`${p.task}:${p.version}`}>
          <p>{`${p.task} · ${p.version}`}</p>
          <pre>{p.template}</pre>
        </div>
      ))}
    </details>
  );
}

export function WorkersScreen() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [created, setCreated] = useState<WorkerTokenCreated | null>(null);

  const workers = useQuery({
    queryKey: ["workers"],
    refetchInterval: 2000,
    queryFn: async () => unwrap<WorkerInfo[]>(await client.workers.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["workers"] });

  const create = (e: FormEvent) => {
    e.preventDefault();
    return guarded(
      async () => {
        setErrors([]);
        const parsed = CreateWorkerBodySchema.safeParse({ name });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.workers.$post({ json: parsed.data });
        if (res.status === 409) return setErrors(["A worker with that name already exists."]);
        if (!res.ok) return setErrors(await failureLines(res, "Could not create the worker."));
        setCreated(await unwrap<WorkerTokenCreated>(res));
        setName("");
        await refresh();
      },
      (msg) => setErrors([msg]),
    );
  };

  const revoke = (id: string) =>
    guarded(
      async () => {
        setErrors([]);
        setConfirming(null);
        const res = await client.workers[":id"].revoke.$post({ param: { id } });
        if (!res.ok) return setErrors(["Could not revoke the worker."]);
        await refresh();
      },
      (msg) => setErrors([msg]),
    );

  return (
    <section>
      <h2>Workers</h2>
      <form className="row" onSubmit={create}>
        <label>
          Worker name
          <input value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <button type="submit">Create worker</button>
      </form>
      {errors.map((msg) => (
        <p key={msg} className="error">
          {msg}
        </p>
      ))}
      {created && (
        <div className="token-box" role="status">
          <p>Copy this token now. It won't be shown again.</p>
          <input readOnly value={created.token} aria-label="Worker token" />
          <button type="button" onClick={() => navigator.clipboard?.writeText(created.token)}>
            Copy
          </button>
          <button type="button" onClick={() => setCreated(null)}>
            Dismiss
          </button>
        </div>
      )}
      {workers.isError && <p className="error">Could not load workers.</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Capabilities</th>
            <th>Last seen</th>
            <th>Revoked</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {workers.data?.map((w) => (
            <Fragment key={w.id}>
              <tr>
                <td>{w.name}</td>
                <td>{w.capabilities.join(", ")}</td>
                <td>{w.lastSeenAt ?? "never"}</td>
                <td>{w.revokedAt ? "revoked" : "no"}</td>
                <td>
                  {!w.revokedAt &&
                    (confirming === w.id ? (
                      <>
                        <button type="button" className="danger" onClick={() => revoke(w.id)}>
                          Confirm revoke
                        </button>
                        <button type="button" onClick={() => setConfirming(null)}>
                          Keep
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        aria-label={`Revoke ${w.name}`}
                        onClick={() => setConfirming(w.id)}
                      >
                        Revoke
                      </button>
                    ))}
                </td>
              </tr>
              <tr>
                <td colSpan={5}>
                  <BasePrompts prompts={w.prompts} />
                </td>
              </tr>
            </Fragment>
          ))}
        </tbody>
      </table>
    </section>
  );
}
