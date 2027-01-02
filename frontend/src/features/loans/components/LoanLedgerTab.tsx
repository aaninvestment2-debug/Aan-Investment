import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/ui/Button";
import { MoneyStrip, type MoneyFigure } from "../../../components/ui/MoneyStrip";
import { ErrorState, LoadingState, SuccessState } from "../../../components/ui/States";
import { ApiError } from "../../../lib/api";
import { formatCurrency } from "../../../lib/format";
import { FIGURE } from "../../../lib/glossary";
import { deleteEntry, getLedger } from "../../ledger/api";
import { EntryForm } from "../../ledger/components/EntryForm";
import { LedgerTable } from "../../ledger/components/LedgerTable";
import { SplitForm } from "../../ledger/components/SplitForm";
import { TransactionForm } from "../../ledger/components/TransactionForm";
import type { LedgerEntry } from "../../ledger/types";
import { BorrowerScopeSelect, useBorrowerScope } from "../../loan-borrowers/components/BorrowerScope";
import type { LoanBorrower } from "../../loan-borrowers/types";

/**
 * The figures for whichever ledger is on screen, added up from the rows it is
 * showing.
 *
 * Nothing is recalculated here: each row's debit, credit, running balance and
 * balance bifurcation were all computed server-side by the one allocation
 * engine. This only sums them, which is why a borrower's figures and the
 * loan's cannot disagree — the loan's rows are every borrower's rows, so the
 * sums are the sums of the same numbers.
 *
 * Entries dated in the future are left out, exactly as every other figure in
 * the app is computed as at today.
 */
function ledgerFigures(entries: LedgerEntry[], borrower: LoanBorrower | null): MoneyFigure[] {
  const posted = entries.filter((e) => !e.isScheduled);
  const sum = (pick: (e: LedgerEntry) => number) => posted.reduce((acc, e) => acc + pick(e), 0);
  const amount = (value: string | null) => Number(value ?? 0);

  const disbursed = sum((e) => (e.vchType === "PAYMENT" ? amount(e.debit) : 0));
  const received = sum((e) => (e.vchType === "RECEIPT" ? amount(e.credit) : 0));
  const interest = sum((e) => (e.vchType === "JOURNAL_INTEREST" ? amount(e.debit) : 0));
  const tds = sum((e) => (e.vchType === "JOURNAL_TDS" ? amount(e.credit) : 0));

  const last = posted.at(-1) ?? null;
  const principalOutstanding = last?.bifurcation.principal ?? 0;
  const interestOutstanding = (last?.bifurcation.interest ?? []).reduce((acc, m) => acc + m.amount, 0);

  const figures: MoneyFigure[] = [];
  if (borrower) {
    figures.push({
      label: "Allocated principal",
      value: formatCurrency(borrower.allocatedPrincipal),
      note: `${Number(borrower.sharePercent)}% of the sanctioned amount`,
    });
  }
  figures.push(
    { label: FIGURE.disbursed, value: formatCurrency(disbursed) },
    { label: FIGURE.received, value: formatCurrency(received) },
    { label: "Interest charged", value: formatCurrency(interest), note: "Before TDS" },
    { label: "TDS", value: formatCurrency(tds) },
    { label: FIGURE.principalOutstanding, value: formatCurrency(principalOutstanding) },
    { label: FIGURE.interestDue, value: formatCurrency(interestOutstanding), note: "After TDS" },
    {
      label: FIGURE.totalPayable,
      value: formatCurrency(last?.balance ?? 0),
      note: "Principal + interest due",
    },
  );
  return figures;
}

/**
 * The loan's ledger: record a disbursement or receipt, then every entry with
 * its running balance and what that balance is made of. Month-end interest
 * and TDS entries are posted automatically.
 *
 * On a loan with several borrowers the selector at the top switches between
 * the consolidated ledger and one borrower's own. They are the same rows read
 * two ways — a borrower's ledger is a filter over the loan's — so the parts
 * always add up to the whole and no entry can be shown or counted twice.
 *
 * A Payment or Receipt recorded by hand can be edited or removed from here —
 * the form above the table switches to that entry. Imported entries are
 * locked and month-end journals are the ledger's own, so neither offers those
 * actions, and the server refuses them either way.
 */
export function LoanLedgerTab({ loanId }: { loanId: string }) {
  const queryClient = useQueryClient();
  const [scope, setScope] = useBorrowerScope();
  const [editing, setEditing] = useState<LedgerEntry | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [approving, setApproving] = useState<LedgerEntry | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["ledger", loanId, scope],
    queryFn: () => getLedger(loanId, scope),
  });

  // A new, edited or removed entry moves every figure about the loan, so
  // refresh all of them — both the scoped ledger and the consolidated one.
  function refresh() {
    for (const queryKey of [
      ["ledger", loanId],
      ["ledger-dpd", loanId],
      ["ledger-schedules", loanId],
      ["loan", loanId],
      ["loans"],
      ["lookup"],
      ["dashboard-summary"],
    ]) {
      queryClient.invalidateQueries({ queryKey });
    }
  }

  async function handleDelete(entry: LedgerEntry) {
    const amount = entry.debit ?? entry.credit ?? "0";
    if (
      !window.confirm(
        `Remove Vch No. ${entry.vchNo} (${entry.vchType === "PAYMENT" ? "disbursement" : "receipt"} of ₹${amount} on ${entry.entryDate})?\n\n` +
          "Month-end interest from that date onward is recalculated.",
      )
    ) {
      return;
    }

    setActionError(null);
    setNotice(null);
    setDeletingId(entry.id);
    try {
      const result = await deleteEntry(loanId, entry.id);
      if (editing?.id === entry.id) setEditing(null);
      setNotice(
        result.pendingChangeRequest
          ? `Removing Vch No. ${entry.vchNo} has been sent for approval. Nothing changes until it is approved.`
          : `Vch No. ${entry.vchNo} removed. Every figure on the loan has been recalculated.`,
      );
      refresh();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : "Could not remove the entry.");
    } finally {
      setDeletingId(null);
    }
  }

  // The ledger is refetched after every change, so the row being edited is re-read from it.
  const editingEntry = editing ? (data?.entries.find((e) => e.id === editing.id) ?? editing) : null;
  const borrowers = data?.borrowers ?? [];
  const scopedBorrower = scope ? (borrowers.find((b) => b.borrowerId === scope) ?? null) : null;

  return (
    <div className="flex flex-col gap-6">
      {borrowers.length > 1 && (
        <BorrowerScopeSelect
          borrowers={borrowers}
          scope={scope}
          onChange={(next) => {
            // An entry belongs to the view it was opened from; changing view
            // mid-edit would leave the form pointing at a row no longer shown.
            setEditing(null);
            setScope(next);
          }}
          consolidatedLabel="Consolidated — the whole loan"
        />
      )}

      {data && <MoneyStrip figures={ledgerFigures(data.entries, scopedBorrower)} />}

      {scopedBorrower && (
        <p className="-mt-3 text-xs text-slate-500">
          {scopedBorrower.borrowerName}'s own ledger — {scopedBorrower.role === "PRIMARY" ? "primary" : "joint"} borrower
          at {Number(scopedBorrower.sharePercent)}%. Voucher numbers run across the whole loan, so this list shows gaps
          where another borrower's entries fall.
        </p>
      )}

      <EntryForm
        key={`${editingEntry?.id ?? "new"}:${scope ?? "all"}`}
        loanId={loanId}
        entry={editingEntry ?? undefined}
        borrowers={borrowers}
        defaultBorrowerId={scope}
        onSaved={() => {
          setActionError(null);
          refresh();
        }}
        onCancel={editingEntry ? () => setEditing(null) : undefined}
      />

      {/* Only on a joint loan, and only in the consolidated view: a split event
          is a fact about the loan, not about one borrower's ledger. */}
      {!scope && !editingEntry && borrowers.length > 1 && (
        <TransactionForm loanId={loanId} borrowers={borrowers} onSaved={refresh} />
      )}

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
      {approving?.allocation && (
        <SplitForm
          key={approving.id}
          loanId={loanId}
          entryId={approving.id}
          title={`Vch No. ${approving.vchNo}`}
          amount={Math.round((approving.allocation.principal + approving.allocation.advance) * 100) / 100}
          onSaved={() => {
            setApproving(null);
            setNotice(`Approval saved for Vch No. ${approving.vchNo}.`);
            refresh();
          }}
          onCancel={() => setApproving(null)}
        />
      )}

      {isLoading && <LoadingState label="Loading ledger..." />}
      {isError && <ErrorState message={error instanceof ApiError ? error.message : "Could not load the ledger."} />}
      {data && (
        <LedgerTable
          entries={data.entries}
          borrowers={borrowers}
          showBorrower={!scope && borrowers.length > 1}
          actions={{
            onEdit: (entry) => {
              setActionError(null);
              setNotice(null);
              setEditing(entry);
              window.scrollTo({ top: 0, behavior: "smooth" });
            },
            onDelete: handleDelete,
            onApprove: (entry) => {
              setActionError(null);
              setNotice(null);
              setApproving(entry);
              window.scrollTo({ top: 0, behavior: "smooth" });
            },
            editingId: editingEntry?.id ?? null,
            deletingId,
          }}
        />
      )}
    </div>
  );
}
