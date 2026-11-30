import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { JobStatus } from "@willy/shared";
import { useState } from "react";
import { guarded, unwrap } from "../api";
import { useClient } from "../client-context";

interface JobSummary {
  id: string;
  type: string;
  status: JobStatus;
  attempts: number;
  lastError: string | null;
  updatedAt: string;
}

export function JobsScreen() {
  const client = useClient();
  const queryClient = useQueryClient();
  const jobs = useQuery({
    queryKey: ["jobs"],
    refetchInterval: 2000,
    queryFn: async () => unwrap<JobSummary[]>(await client.jobs.$get({ query: {} })),
  });

  const [error, setError] = useState<string | null>(null);

  const sendPing = () =>
    guarded(async () => {
      setError(null);
      const res = await client.jobs.ping.$post({ json: { message: "ping" } });
      if (!res.ok) return setError("Could not send the ping.");
      await queryClient.invalidateQueries({ queryKey: ["jobs"] });
    }, setError);

  return (
    <section>
      <h2>Jobs</h2>
      <button type="button" onClick={sendPing}>
        Send ping
      </button>
      {error && <p className="error">{error}</p>}
      {jobs.isError && <p className="error">Could not load jobs.</p>}
      <table>
        <thead>
          <tr>
            <th>Type</th>
            <th>Status</th>
            <th>Attempts</th>
            <th>Last error</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody>
          {jobs.data?.map((j) => (
            <tr key={j.id}>
              <td>{j.type}</td>
              <td>{j.status}</td>
              <td>{j.attempts}</td>
              <td>{j.lastError ?? ""}</td>
              <td>{j.updatedAt}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
