import { useState } from "react";
import { Card } from "../../../components/ui/Card";
import { Button } from "../../../components/ui/Button";
import { SelectField, TextField, TextAreaField } from "../../../components/ui/Field";
import { ErrorState, SuccessState } from "../../../components/ui/States";
import { ApiError } from "../../../lib/api";
import { formatCurrency } from "../../../lib/format";
import { createTransaction } from "../api";
import type { LoanBorrower } from "../../loan-borrowers/types";

/** Today in the user's own calendar — toISOString() would give yesterday's date before 05:30 IST. */
function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Amounts compared in whole paise, so 0.1 + 0.2 never fails on a float artefact. */
const paise = (value: number | string): number => Math.round((Number(value) || 0) * 100);

/**
 * Largest-remainder split in whole paise: the parts always come to the total
 * exactly, with the rounding remainder going to the largest shares. The same
 * method the server uses, run here only so the operator sees the figures
 * before saving — what is written is what the server works out.
 */
function splitByShares(totalAmount: number, holders: LoanBorrower[]): Record<string, number> {
  const out: Record<string, number> = {};
  if (holders.length === 0) return out;

  const totalPaise = paise(totalAmount);
  const shareBp = holders.map((h) => Math.round((Number(h.sharePercent) || 0) * 10_000));
  const totalBp = shareBp.reduce((sum, b) => sum + b, 0);
  if (totalBp <= 0) return Object.fromEntries(holders.map((h) => [h.borrowerId, 0]));

  const exact = holders.map((_, i) => (totalPaise * shareBp[i]!) / totalBp);
  const floors = exact.map(Math.floor);
  let left = totalPaise - floors.reduce((sum, f) => sum + f, 0);

  const order = holders
    .map((h, i) => ({ id: h.borrowerId, remainder: exact[i]! - floors[i]!, share: shareBp[i]! }))
    .sort((a, b) => b.remainder - a.remainder || b.share - a.share || a.id.localeCompare(b.id));
  const bonus = new Set<string>();
  for (const o of order) {
    if (left <= 0) break;
    bonus.add(o.id);
    left -= 1;
  }

  holders.forEach((h, i) => {
    out[h.borrowerId] = (floors[i]! + (bonus.has(h.borrowerId) ? 1 : 0)) / 100;
  });
  return out;
}

/**
 * One money event on the loan, split across its borrowers.
 *
 * This is how a loan-level disbursement is recorded: the amount is stated
 * once, the shares split it, and every part is written in a single database
 * transaction under one transaction id. The parts must come to the total to
 * the paisa — checked here as it is typed, and again by the server, which
 * refuses to write any of them otherwise. There is no state in which a loan
 * has been part-disbursed.
 *
 * A receipt is normally NOT recorded here: money received belongs to the
 * borrower who actually paid it, so it goes in as a single entry against
 * them. Splitting a receipt is offered only for the case where one payment
 * genuinely was made jointly, and even then the operator says who paid what.
 */
export function TransactionForm({
  loanId,
  borrowers,
  onSaved,
}: {
  loanId: string;
  /** The loan's roster. The active rows are who a split can land on. */
  borrowers: LoanBorrower[];
  onSaved: () => void;
}) {
  const active = borrowers.filter((b) => b.status === "ACTIVE");

  const [txnDate, setTxnDate] = useState(todayIso());
  const [txnType, setTxnType] = useState<"PAYMENT" | "RECEIPT">("PAYMENT");
  const [totalAmount, setTotalAmount] = useState("");
  const [narration, setNarration] = useState("");
  const [isCustom, setIsCustom] = useState(false);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState<string | null>(null);

  const total = Number(totalAmount) || 0;
  const byShares = splitByShares(total, active);
  const amounts: Record<string, string> = Object.fromEntries(
    active.map((b) => [b.borrowerId, isCustom ? (overrides[b.borrowerId] ?? "") : (byShares[b.borrowerId] ?? 0).toFixed(2)]),
  );

  const partsPaise = active.reduce((sum, b) => sum + paise(amounts[b.borrowerId] ?? 0), 0);
  const tiesOut = partsPaise === paise(total);

  function reset() {
    setTotalAmount("");
    setNarration("");
    setOverrides({});
    setIsCustom(false);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setFieldErrors([]);
    setSaved(null);

    if (total <= 0) {
      setError("Enter a valid amount.");
      return;
    }
    if (!tiesOut) {
      setError(
        `The split comes to ${formatCurrency(partsPaise / 100, 2)} but the ${txnType === "PAYMENT" ? "disbursement" : "receipt"} is for ${formatCurrency(total, 2)}. They must be equal to the paisa.`,
      );
      return;
    }

    setIsSaving(true);
    try {
      const result = await createTransaction(loanId, {
        txnDate,
        txnType,
        totalAmount: total,
        narration: narration || undefined,
        // Only sent when the operator overrode them. Left out, the roster's
        // own shares decide, which keeps one source of truth for the split.
        splits: isCustom
          ? active.map((b) => ({ borrowerId: b.borrowerId, amount: Number(amounts[b.borrowerId] ?? 0) }))
          : undefined,
      });
      setSaved(
        result.pendingChangeRequest
          ? "Sent for approval. Nothing has been posted to the ledger yet — the whole event is held together and goes in once an approver accepts it."
          : `Recorded as one event across ${result.transaction?.entries.length ?? active.length} borrower entries. Every figure on the loan has been recalculated.`,
      );
      reset();
      onSaved();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setFieldErrors((err.details ?? []).map((d) => `${d.field}: ${d.message}`));
      } else {
        setError(err instanceof Error ? err.message : "Failed to record the event.");
      }
    } finally {
      setIsSaving(false);
    }
  }

  if (active.length < 2) return null;

  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900">Record a loan-level event, split across borrowers</h2>
        <p className="text-xs text-slate-500">
          One amount, split by the shares. Saved as a single event — all of it, or none of it.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 lg:items-end">
          <TextField label="Date" type="date" value={txnDate} onChange={(e) => setTxnDate(e.target.value)} required />
          <SelectField
            label="Type"
            value={txnType}
            onChange={(e) => setTxnType(e.target.value as "PAYMENT" | "RECEIPT")}
          >
            <option value="PAYMENT">Disbursement — paid to the borrowers</option>
            <option value="RECEIPT">Receipt — received jointly</option>
          </SelectField>
          <TextField
            label="Total amount (₹)"
            type="number"
            min="0"
            step="0.01"
            value={totalAmount}
            onChange={(e) => setTotalAmount(e.target.value)}
            required
          />
          <TextAreaField label="Narration" value={narration} onChange={(e) => setNarration(e.target.value)} />
        </div>

        {txnType === "RECEIPT" && (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            A receipt belongs to whoever actually paid it. Split one here only if the payment genuinely came from
            several borrowers at once — otherwise record it as a single receipt against the borrower who paid, on the
            form above.
          </p>
        )}

        <div className="overflow-x-auto rounded-lg border border-slate-300">
          <table className="min-w-full divide-y divide-slate-200 text-sm">
            <thead className="bg-slate-50">
              <tr>
                <th scope="col" className="px-4 py-2 text-left text-xs font-semibold text-slate-600">Borrower</th>
                <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-slate-600">Share</th>
                <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-slate-600">Amount (₹)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {active.map((b) => (
                <tr key={b.borrowerId}>
                  <td className="px-4 py-2">{b.borrowerName}</td>
                  <td className="px-4 py-2 text-right tabular-nums text-slate-500">{Number(b.sharePercent)}%</td>
                  <td className="px-4 py-2 text-right">
                    {isCustom ? (
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        className="w-36 rounded-md border border-slate-300 px-2.5 py-1.5 text-right text-sm tabular-nums text-slate-900 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                        value={amounts[b.borrowerId] ?? ""}
                        onChange={(e) => setOverrides({ ...overrides, [b.borrowerId]: e.target.value })}
                        aria-label={`Amount for ${b.borrowerName}`}
                      />
                    ) : (
                      <span className="tabular-nums">{total > 0 ? formatCurrency(byShares[b.borrowerId] ?? 0, 2) : "—"}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot className="border-t-2 border-slate-300 bg-slate-50 font-semibold text-slate-900">
              <tr>
                <td className="px-4 py-2" colSpan={2}>
                  Total
                </td>
                <td className={`px-4 py-2 text-right tabular-nums ${tiesOut ? "" : "text-dr"}`}>
                  {formatCurrency(partsPaise / 100, 2)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" disabled={isSaving || total <= 0 || !tiesOut}>
            {isSaving ? "Recording…" : "Record event"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              // Entering the custom split starts from what the shares give, so
              // the operator adjusts a figure rather than typing it from scratch.
              if (!isCustom) {
                setOverrides(Object.fromEntries(active.map((b) => [b.borrowerId, (byShares[b.borrowerId] ?? 0).toFixed(2)])));
              }
              setIsCustom((c) => !c);
            }}
            disabled={isSaving}
          >
            {isCustom ? "Use the shares" : "Set the amounts myself"}
          </Button>
          {!tiesOut && total > 0 && (
            <span className="text-xs text-dr">
              The parts must come to {formatCurrency(total, 2)} exactly.
            </span>
          )}
        </div>
      </form>

      {saved && (
        <div className="mt-3">
          <SuccessState message={saved} />
        </div>
      )}
      {error && (
        <div className="mt-3">
          <ErrorState message={error} />
          {fieldErrors.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-sm text-red-700">
              {fieldErrors.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
