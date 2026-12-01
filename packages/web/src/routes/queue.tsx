import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type Factor,
  type LeadList,
  type LeadRow,
  LeadStatusSchema,
  RegionSchema,
  type RequalifyResult,
  type Service,
  type StatusReason,
  type Verdict,
} from "@willy/shared";
import { Fragment, useState } from "react";
import { guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { twoDecimals } from "../format";
import { SKIP_REASONS, STATUS_LABELS } from "./signal-render";

const REASON_LINKS: { reason: Verdict; label: string }[] = [
  { reason: "below_cutoff", label: "below cutoff" },
  { reason: "llm_disqualified", label: "LLM-disqualified" },
  { reason: "no_service_passes", label: "no service passes" },
];

export function skipLines(result: RequalifyResult): string[] {
  return result.skipped.map((s) => `${s.service}: ${SKIP_REASONS[s.reason]}`);
}

function Breakdown({ factors }: { factors: Factor[] }) {
  return (
    <ul className="breakdown">
      {factors.map((f) => (
        <li key={f.name}>
          <strong>{f.name}</strong> {twoDecimals(f.value)}: {f.reason}
        </li>
      ))}
    </ul>
  );
}

function Row({
  rank,
  lead,
  onChanged,
}: {
  rank: number;
  lead: LeadRow;
  onChanged: () => Promise<void>;
}) {
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const param = { companyId: lead.companyId };

  const reject = () =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].transitions.$post({
        param,
        json: { to: "disqualified", ...(reason.trim() && { reason: reason.trim() }) },
      });
      if (!res.ok) return setError("Could not mark the lead not a fit.");
      setRejecting(false);
      await onChanged();
    }, setError);

  const requalify = () =>
    guarded(async () => {
      setError(null);
      const res = await client.leads[":companyId"].requalify.$post({ param, json: {} });
      if (res.status === 409) return setError("This lead cannot be re-qualified.");
      if (!res.ok) return setError("Could not re-qualify the lead.");
      const result = (await res.json()) as RequalifyResult;
      const skipped = skipLines(result);
      setNotice([`${result.queued} queued`, ...skipped].join("; "));
      await onChanged();
    }, setError);

  return (
    <Fragment>
      <tr>
        <td>{rank}</td>
        <td>
          <Link to="/leads/$id" params={{ id: lead.companyId }}>
            {lead.name}
          </Link>
          <br />
          <small className="muted">{lead.domain}</small>
        </td>
        <td>{lead.topService?.name ?? "none"}</td>
        <td>{lead.score ?? "–"}</td>
        <td>
          {lead.rationale?.text}
          {lead.rationale?.uncited && <span className="badge weak">uncited</span>}
        </td>
        <td>
          <div className="actions">
            <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
              Breakdown
            </button>
            <Link to="/leads/$id" params={{ id: lead.companyId }}>
              Open
            </Link>
            <button type="button" onClick={() => setRejecting(!rejecting)}>
              Not a fit
            </button>
            <button type="button" onClick={requalify}>
              Re-qualify
            </button>
          </div>
        </td>
      </tr>
      {(open || rejecting || notice || error) && (
        <tr>
          <td colSpan={6}>
            {open && <Breakdown factors={lead.breakdown} />}
            {rejecting && (
              <div className="row">
                <label>
                  Reason
                  <input value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                <button type="button" className="danger" onClick={reject}>
                  Confirm not a fit
                </button>
              </div>
            )}
            {notice && <p className="notice">{notice}</p>}
            {error && <p className="error">{error}</p>}
          </td>
        </tr>
      )}
    </Fragment>
  );
}

export function QueueScreen() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [service, setService] = useState("");
  const [region, setRegion] = useState("");
  const [status, setStatus] = useState("");
  const [reason, setReason] = useState<StatusReason>(null);

  const services = useQuery({
    queryKey: ["services"],
    queryFn: async () => unwrap<Service[]>(await client.services.$get()),
  });
  const leads = useInfiniteQuery({
    queryKey: ["leads", { service, region, status, reason }],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: LeadList) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadList>(
        await client.leads.$get({
          query: {
            ...(service && { service }),
            ...(region && { region: region as (typeof RegionSchema.options)[number] }),
            ...(status && { status }),
            ...(reason && { reason }),
            ...(pageParam && { cursor: pageParam }),
          },
        }),
      ),
  });
  const rows = leads.data?.pages.flatMap((p) => p.items) ?? [];
  const counts = leads.data?.pages[0]?.counts;
  const changed = () => queryClient.invalidateQueries({ queryKey: ["leads"] });

  return (
    <section>
      <h2>Queue</h2>
      <div className="row">
        <label>
          Service
          <select value={service} onChange={(e) => setService(e.target.value)}>
            <option value="">All services</option>
            {services.data?.map((s) => (
              <option key={s.slug} value={s.slug}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Region
          <select value={region} onChange={(e) => setRegion(e.target.value)}>
            <option value="">All regions</option>
            {RegionSchema.options.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Ready and new</option>
            {LeadStatusSchema.options.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {counts && (
        <p className="row">
          {REASON_LINKS.map(({ reason: r, label }) => (
            <button
              key={r}
              type="button"
              className="link"
              aria-pressed={reason === r}
              onClick={() => setReason(reason === r ? null : r)}
            >
              {`${counts[r]} ${label}`}
            </button>
          ))}
        </p>
      )}
      {leads.isError && <p className="error">Could not load the queue.</p>}
      {leads.isSuccess && rows.length === 0 && <p>No leads match these filters.</p>}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Rank</th>
              <th>Company</th>
              <th>Top service</th>
              <th>Score</th>
              <th>Why</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((lead, i) => (
              <Row key={lead.companyId} rank={i + 1} lead={lead} onChanged={changed} />
            ))}
          </tbody>
        </table>
      )}
      {leads.hasNextPage && (
        <div className="row">
          <button
            type="button"
            disabled={leads.isFetchingNextPage}
            onClick={() => leads.fetchNextPage()}
          >
            Load more
          </button>
        </div>
      )}
    </section>
  );
}
