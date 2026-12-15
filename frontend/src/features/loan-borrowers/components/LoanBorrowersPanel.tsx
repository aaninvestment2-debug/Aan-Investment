import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Badge } from "../../../components/ui/Badge";
import { Button } from "../../../components/ui/Button";
import { Panel } from "../../../components/ui/Facts";
import { SelectField, TextField } from "../../../components/ui/Field";
import { EmptyState, ErrorState, LoadingState, SuccessState } from "../../../components/ui/States";
import { ApiError } from "../../../lib/api";
import { formatCurrency } from "../../../lib/format";
import { useBorrowerLookup } from "../../lookup/hooks";
import { addLoanBorrower, listLoanBorrowers, removeLoanBorrower, updateLoanBorrower } from "../api";
import type { LoanBorrower, RosterChangeResult } from "../types";

/** Shares as whole basis points, so totals are compared exactly rather than as floats. */
const bp = (percent: number | string): number => Math.round((Number(percent) || 0) * 10_000);

/**
 * Restates `others` so that they and `reserved` together come to exactly
 * 100%, keeping the ratio the others already stand in. Used to propose what
 * everyone else moves to when one borrower's share changes, so the operator is
 * never asked to make the arithmetic work by hand.
 */
function shareOthersDownTo(
  others: { borrowerId: string; sharePercent: number }[],
  reserved: number,
): Record<string, number> {
  const target = 1_000_000 - bp(reserved);
  const out: Record<string, number> = {};
  if (others.length === 0 || target < 0) return out;

  const total = others.reduce((sum, o) => sum + bp(o.sharePercent), 0);
  const exact = others.map((o) => ({
    borrowerId: o.borrowerId,
    value: total > 0 ? (bp(o.sharePercent) / total) * target : target / others.length,
  }));

  let left = target - exact.reduce((sum, e) => sum + Math.floor(e.value), 0);
  const order = [...exact].sort(
    (a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)) || a.borrowerId.localeCompare(b.borrowerId),
  );
  const bonus = new Set<string>();
  for (const e of order) {
    if (left <= 0) break;
    bonus.add(e.borrowerId);
    left -= 1;
  }

  for (const e of exact) out[e.borrowerId] = (Math.floor(e.value) + (bonus.has(e.borrowerId) ? 1 : 0)) / 10_000;
  return out;
}

/** What a roster write means for the user: applied, or waiting for an approver. */
function resultNotice(result: RosterChangeResult, applied: string): string {
  return result.pendingChangeRequest
    ? "Sent for approval. Nothing has changed on the loan yet — the roster below is still as it was, and the change takes effect once an approver accepts it."
    : applied;
}

/**
 * Who carries this loan: every borrower on it, in what role, for what share,
 * and what that share comes to in principal — with a way through to each
 * borrower's own ledger and DPD.
 *
 * The share is the default split for loan-level events from here on. It is
 * never a claim over entries already posted: changing it moves nothing that
 * has happened, which is why a borrower with ledger entries is deactivated
 * rather than removed.
 */
export function LoanBorrowersPanel({ loanId }: { loanId: string }) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { data: roster, isLoading, isError, error } = useQuery({
    queryKey: ["loan-borrowers", loanId],
    queryFn: () => listLoanBorrowers(loanId),
  });

  /** Who is on the loan, and for how much, decides every figure below it. */
  function refresh() {
    for (const queryKey of [
      ["loan-borrowers", loanId],
      ["loan", loanId],
      ["ledger", loanId],
      ["ledger-dpd", loanId],
      ["ledger-schedules", loanId],
      ["loans"],
    ]) {
      queryClient.invalidateQueries({ queryKey });
    }
  }

  function onWrite(result: RosterChangeResult, applied: string) {
    setActionError(null);
    setNotice(resultNotice(result, applied));
    refresh();
  }

  function onWriteError(err: unknown, fallback: string) {
    setNotice(null);
    setActionError(err instanceof ApiError ? err.message : fallback);
  }

  const setStatus = useMutation({
    mutationFn: ({ borrowerId, status }: { borrowerId: string; status: "ACTIVE" | "INACTIVE" }) =>
      updateLoanBorrower(loanId, borrowerId, { status }),
    onSuccess: (result, vars) =>
      onWrite(
        result,
        vars.status === "INACTIVE"
          ? "Borrower deactivated. They take no part in future disbursements or interest, and every entry already on their ledger stays exactly as it was."
          : "Borrower reactivated. They are back in the split for future loan-level events.",
      ),
    onError: (err) => onWriteError(err, "Could not change the borrower's status."),
  });

  const remove = useMutation({
    mutationFn: (borrowerId: string) => removeLoanBorrower(loanId, borrowerId),
    onSuccess: (result) =>
      onWrite(result, "Borrower taken off the loan. Their share went back to the others in the ratio they already stood in."),
    onError: (err) => onWriteError(err, "Could not take the borrower off the loan."),
  });

  if (isLoading) return <LoadingState label="Loading borrowers..." />;
  if (isError) {
    return <ErrorState message={error instanceof ApiError ? error.message : "Could not load this loan's borrowers."} />;
  }
  if (!roster || roster.length === 0) return <EmptyState message="This loan has no borrowers on record." />;

  const totalPercent = roster.reduce((sum, r) => sum + bp(r.sharePercent), 0) / 10_000;
  const totalAllocated = roster.reduce((sum, r) => sum + r.allocatedPrincipal, 0);

  return (
    <div className="flex flex-col gap-6">
      {notice && (
        <div className="flex flex-wrap items-center gap-3">
          <div className="grow">
            <SuccessState message={notice} />
          </div>
          <Button variant="ghost" onClick={() => setNotice(null)}>
            Dismiss
          </Button>
        </div>
      )}
      {actionError && <ErrorState message={actionError} />}

      <Panel
        title={roster.length === 1 ? "Borrower" : `Borrowers (${roster.length})`}
        aside={<span className="text-sm text-slate-500">Allocation totals {Number(totalPercent.toFixed(4))}%</span>}
      >
        <div className="-mx-5 overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead>
              <tr>
                <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Borrower</th>
                <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Role</th>
                <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Share</th>
                <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Allocated principal</th>
                <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Status</th>
                <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Their figures</th>
                <th scope="col" className="px-5 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {roster.map((r) => (
                <tr key={r.borrowerId}>
                  <td className="px-5 py-2.5">
                    <Link to={`/borrowers/${r.borrowerId}`} className="font-medium text-accent hover:underline">
                      {r.borrowerName}
                    </Link>
                    <span className="ml-2 text-xs text-slate-400">{r.borrowerCode}</span>
                  </td>
                  <td className="px-5 py-2.5">
                    {r.role === "PRIMARY" ? (
                      <span className="inline-flex items-center rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-medium text-white">
                        Primary
                      </span>
                    ) : (
                      <span className="inline-flex items-center rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                        Joint
                      </span>
                    )}
                  </td>
                  <td className="px-5 py-2.5 text-right tabular-nums">{Number(r.sharePercent)}%</td>
                  <td className="px-5 py-2.5 text-right tabular-nums">{formatCurrency(r.allocatedPrincipal)}</td>
                  <td className="px-5 py-2.5">
                    <Badge status={r.status} />
                  </td>
                  <td className="px-5 py-2.5 text-right">
                    <Link
                      to={`/loans/${loanId}?tab=ledger&borrowerId=${r.borrowerId}`}
                      className="text-xs font-medium text-accent hover:underline"
                    >
                      Ledger
                    </Link>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <Link
                      to={`/loans/${loanId}?tab=dpd&borrowerId=${r.borrowerId}`}
                      className="text-xs font-medium text-accent hover:underline"
                    >
                      DPD
                    </Link>
                    <span className="mx-1.5 text-slate-300">·</span>
                    <Link
                      to={`/loans/${loanId}?tab=schedule&borrowerId=${r.borrowerId}`}
                      className="text-xs font-medium text-accent hover:underline"
                    >
                      Schedule
                    </Link>
                  </td>
                  <td className="px-5 py-2.5 text-right">
                    {r.role === "JOINT" && (
                      <>
                        <Button
                          variant="ghost"
                          disabled={setStatus.isPending}
                          onClick={() =>
                            setStatus.mutate({
                              borrowerId: r.borrowerId,
                              status: r.status === "ACTIVE" ? "INACTIVE" : "ACTIVE",
                            })
                          }
                        >
                          {r.status === "ACTIVE" ? "Deactivate" : "Reactivate"}
                        </Button>
                        <Button
                          variant="ghost"
                          className="text-dr"
                          disabled={remove.isPending}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Take ${r.borrowerName} off loan? Their ${Number(r.sharePercent)}% goes back to the other borrowers in the ratio they already stand in.\n\n` +
                                  "Only possible while they have posted nothing. A borrower with ledger entries is deactivated instead, so their history stays attributable.",
                              )
                            ) {
                              remove.mutate(r.borrowerId);
                            }
                          }}
                        >
                          Remove
                        </Button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t-2 border-slate-200 font-semibold text-slate-900">
              <tr>
                <td className="px-5 py-2.5" colSpan={2}>
                  Total
                </td>
                <td className="px-5 py-2.5 text-right tabular-nums">{Number(totalPercent.toFixed(4))}%</td>
                <td className="px-5 py-2.5 text-right tabular-nums">{formatCurrency(totalAllocated)}</td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      </Panel>

      <ShareEditor loanId={loanId} roster={roster} onWrite={onWrite} onWriteError={onWriteError} />
      <AddJointBorrower loanId={loanId} roster={roster} onWrite={onWrite} onWriteError={onWriteError} />
    </div>
  );
}

type WriteHandlers = {
  onWrite: (result: RosterChangeResult, applied: string) => void;
  onWriteError: (err: unknown, fallback: string) => void;
};

/**
 * Restating the shares of the borrowers already on the loan. Every share is
 * shown at once because they are one figure between them: moving one means
 * moving another, and a roster that does not come to 100% is refused.
 *
 * A change applies to future transactions only. Nothing posted is touched, and
 * for anyone without authority to change a loan it is held for approval before
 * it applies at all.
 */
function ShareEditor({ loanId, roster, onWrite, onWriteError }: { loanId: string; roster: LoanBorrower[] } & WriteHandlers) {
  const active = useMemo(() => roster.filter((r) => r.status === "ACTIVE"), [roster]);
  const [draft, setDraft] = useState<Record<string, string> | null>(null);

  const shares = draft ?? Object.fromEntries(active.map((r) => [r.borrowerId, String(Number(r.sharePercent))]));
  const totalBp = active.reduce((sum, r) => sum + bp(shares[r.borrowerId] ?? 0), 0);
  const isExact = totalBp === 1_000_000;
  const isChanged = active.some((r) => bp(shares[r.borrowerId] ?? 0) !== bp(r.sharePercent));

  const save = useMutation({
    mutationFn: () => {
      // One call restates the lot: the primary carries `sharePercent` and
      // everybody else travels in `rebalance`, so the roster is never written
      // in a half-changed state.
      const primary = active.find((r) => r.role === "PRIMARY") ?? active[0]!;
      const rebalance: Record<string, number> = {};
      for (const r of active) {
        if (r.borrowerId === primary.borrowerId) continue;
        rebalance[r.borrowerId] = Number(shares[r.borrowerId] ?? 0);
      }
      return updateLoanBorrower(loanId, primary.borrowerId, {
        sharePercent: Number(shares[primary.borrowerId] ?? 0),
        rebalance,
      });
    },
    onSuccess: (result) => {
      setDraft(null);
      onWrite(result, "Shares restated. They decide how future loan-level events are split; nothing already posted has moved.");
    },
    onError: (err) => onWriteError(err, "Could not restate the shares."),
  });

  if (active.length < 2) return null;

  return (
    <Panel
      title="Allocation"
      aside={
        <span className={`text-sm tabular-nums ${isExact ? "text-slate-500" : "text-dr font-semibold"}`}>
          {Number((totalBp / 10_000).toFixed(4))}% of 100%
        </span>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {active.map((r) => (
            <TextField
              key={r.borrowerId}
              label={`${r.borrowerName} (${r.role === "PRIMARY" ? "primary" : "joint"})`}
              type="number"
              min="0"
              max="100"
              step="0.0001"
              value={shares[r.borrowerId] ?? ""}
              onChange={(e) => setDraft({ ...shares, [r.borrowerId]: e.target.value })}
            />
          ))}
        </div>
        {!isExact && (
          <ErrorState
            message={`The shares come to ${Number((totalBp / 10_000).toFixed(4))}%. They must total exactly 100% before they can be saved.`}
          />
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!isExact || !isChanged || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "Saving…" : "Save allocation"}
          </Button>
          {isChanged && (
            <Button type="button" variant="secondary" onClick={() => setDraft(null)} disabled={save.isPending}>
              Reset
            </Button>
          )}
        </div>
        <p className="text-xs text-slate-500">
          A new allocation applies to what happens next. Disbursements, receipts and interest already posted keep the
          borrower they were recorded against — the loan's history is not rewritten.
        </p>
      </div>
    </Panel>
  );
}

/**
 * Adding a joint borrower. The share they come in on has to come from
 * somewhere, so the others' shares are shown scaled down pro rata and can be
 * overridden before saving. A loan's primary borrower is fixed at creation and
 * cannot be added or replaced here.
 */
function AddJointBorrower({ loanId, roster, onWrite, onWriteError }: { loanId: string; roster: LoanBorrower[] } & WriteHandlers) {
  const { data: borrowers, isLoading } = useBorrowerLookup();
  const [isOpen, setIsOpen] = useState(false);
  const [borrowerId, setBorrowerId] = useState("");
  const [sharePercent, setSharePercent] = useState("");
  const [overrides, setOverrides] = useState<Record<string, string>>({});

  const active = roster.filter((r) => r.status === "ACTIVE");
  const onLoan = new Set(roster.map((r) => r.borrowerId));
  const choices = (borrowers ?? []).filter((b) => !onLoan.has(b.id));

  const proposed = shareOthersDownTo(
    active.map((r) => ({ borrowerId: r.borrowerId, sharePercent: Number(r.sharePercent) })),
    Number(sharePercent) || 0,
  );
  const rebalance: Record<string, string> = Object.fromEntries(
    active.map((r) => [r.borrowerId, overrides[r.borrowerId] ?? String(Number((proposed[r.borrowerId] ?? 0).toFixed(4)))]),
  );
  const totalBp = bp(sharePercent) + active.reduce((sum, r) => sum + bp(rebalance[r.borrowerId] ?? 0), 0);
  const isExact = totalBp === 1_000_000;

  function reset() {
    setBorrowerId("");
    setSharePercent("");
    setOverrides({});
  }

  const add = useMutation({
    mutationFn: () =>
      addLoanBorrower(loanId, {
        borrowerId,
        sharePercent: Number(sharePercent),
        rebalance: Object.fromEntries(active.map((r) => [r.borrowerId, Number(rebalance[r.borrowerId] ?? 0)])),
      }),
    onSuccess: (result) => {
      reset();
      setIsOpen(false);
      onWrite(result, "Joint borrower added. They take their share of loan-level events from here on.");
    },
    onError: (err) => onWriteError(err, "Could not add the borrower."),
  });

  if (!isOpen) {
    return (
      <div>
        <Button type="button" variant="secondary" onClick={() => setIsOpen(true)}>
          Add a joint borrower
        </Button>
      </div>
    );
  }

  return (
    <Panel
      title="Add a joint borrower"
      aside={
        <span className={`text-sm tabular-nums ${isExact ? "text-slate-500" : "text-dr font-semibold"}`}>
          {Number((totalBp / 10_000).toFixed(4))}% of 100%
        </span>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SelectField label="Borrower" value={borrowerId} onChange={(e) => setBorrowerId(e.target.value)} required>
            <option value="">{isLoading ? "Loading borrowers..." : "Select a borrower"}</option>
            {choices.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.borrowerCode})
              </option>
            ))}
          </SelectField>
          <TextField
            label="Their share %"
            type="number"
            min="0"
            max="100"
            step="0.0001"
            value={sharePercent}
            onChange={(e) => setSharePercent(e.target.value)}
            required
          />
        </div>

        <div>
          <p className="mb-2 text-xs text-slate-500">
            What the borrowers already on the loan move to, so the allocation still totals 100%. Proposed in the ratio
            they already stand in — change any of them if that is not how the share should come out.
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {active.map((r) => (
              <TextField
                key={r.borrowerId}
                label={`${r.borrowerName} — now ${Number(r.sharePercent)}%`}
                type="number"
                min="0"
                max="100"
                step="0.0001"
                value={rebalance[r.borrowerId] ?? ""}
                onChange={(e) => setOverrides({ ...overrides, [r.borrowerId]: e.target.value })}
              />
            ))}
          </div>
        </div>

        {!isExact && (
          <ErrorState
            message={`The allocation comes to ${Number((totalBp / 10_000).toFixed(4))}%. It must total exactly 100% before the borrower can be added.`}
          />
        )}

        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!borrowerId || !isExact || add.isPending} onClick={() => add.mutate()}>
            {add.isPending ? "Adding…" : "Add borrower"}
          </Button>
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              reset();
              setIsOpen(false);
            }}
            disabled={add.isPending}
          >
            Cancel
          </Button>
        </div>
      </div>
    </Panel>
  );
}
