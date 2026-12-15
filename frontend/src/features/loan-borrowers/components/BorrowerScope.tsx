import { useSearchParams } from "react-router-dom";
import type { LoanBorrower } from "../types";

/**
 * Which borrower's figures are being looked at, kept in the URL
 * (?borrowerId=…) so an individual ledger can be linked to, bookmarked and
 * returned to with the back button — the Borrower page links straight into a
 * borrower's own ledger that way.
 *
 * Null is the consolidated view: the loan as a whole.
 */
export function useBorrowerScope(): [string | null, (borrowerId: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const scope = params.get("borrowerId");

  const setScope = (borrowerId: string | null) => {
    const next = new URLSearchParams(params);
    if (borrowerId) next.set("borrowerId", borrowerId);
    else next.delete("borrowerId");
    setParams(next, { replace: true });
  };

  return [scope, setScope];
}

/**
 * The borrower selector: Consolidated, then one button per borrower on the
 * loan. Renders nothing on a loan with a single borrower, where the
 * consolidated view and that borrower's view are the same thing.
 *
 * The two views read the same rows — a borrower's ledger is a filter over the
 * loan's, never a second copy — so switching between them can never show a
 * figure twice or lose one.
 */
export function BorrowerScopeSelect({
  borrowers,
  scope,
  onChange,
  consolidatedLabel = "Consolidated",
}: {
  borrowers: LoanBorrower[];
  scope: string | null;
  onChange: (borrowerId: string | null) => void;
  consolidatedLabel?: string;
}) {
  if (borrowers.length < 2) return null;

  const pill = (isActive: boolean) =>
    `rounded-full border px-3 py-1 text-sm font-medium transition-colors ${
      isActive
        ? "border-slate-900 bg-slate-900 text-white"
        : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"
    }`;

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Whose figures to show">
      <span className="text-xs font-medium text-slate-500">Showing</span>
      <button type="button" className={pill(scope === null)} onClick={() => onChange(null)} aria-pressed={scope === null}>
        {consolidatedLabel}
      </button>
      {borrowers.map((b) => (
        <button
          key={b.borrowerId}
          type="button"
          className={pill(scope === b.borrowerId)}
          onClick={() => onChange(b.borrowerId)}
          aria-pressed={scope === b.borrowerId}
          title={`${b.borrowerName} — ${b.role === "PRIMARY" ? "primary" : "joint"} borrower, ${Number(b.sharePercent)}%`}
        >
          {b.borrowerName}
          <span className="ml-1.5 text-xs font-normal opacity-70">{Number(b.sharePercent)}%</span>
          {b.status === "INACTIVE" && <span className="ml-1.5 text-xs font-normal opacity-70">(inactive)</span>}
        </button>
      ))}
    </div>
  );
}
