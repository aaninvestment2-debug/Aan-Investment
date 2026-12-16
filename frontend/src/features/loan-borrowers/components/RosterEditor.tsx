import { Button } from "../../../components/ui/Button";
import { SelectField } from "../../../components/ui/Field";
import { ErrorState } from "../../../components/ui/States";
import { formatCurrency } from "../../../lib/format";
import { useBorrowerLookup } from "../../lookup/hooks";
import { checkRoster, rebalanceToFull } from "../types";
import type { RosterDraftRow } from "../types";

/**
 * Whether a loan is carried by one borrower or several — chosen here, when the
 * loan is created, not when a borrower is created. A borrower is just a
 * borrower; being joint is a property of the loan they are on, and the same
 * borrower can be primary on one loan and joint on another.
 */
export type LoanBorrowerMode = "INDIVIDUAL" | "JOINT";

export const modeOf = (rows: RosterDraftRow[]): LoanBorrowerMode =>
  rows.length > 1 ? "JOINT" : "INDIVIDUAL";

/** Even shares to 4 decimal places, with the rounding remainder given out a basis point at a time. */
function evenShares(count: number): string[] {
  const each = Math.floor(1_000_000 / count);
  let left = 1_000_000 - each * count;
  return Array.from({ length: count }, () => {
    const bp = each + (left > 0 ? 1 : 0);
    if (left > 0) left -= 1;
    return String(bp / 10_000);
  });
}

/**
 * The borrower roster a loan is created with: who is on it, which one is the
 * primary borrower, and what share of the loan each carries.
 *
 * The share is what every loan-level event is split by afterwards — a
 * disbursement, and the month-end interest each borrower accrues on their own
 * balance. It is not an equal split unless the user makes it one, which is
 * what "configurable allocation" means: the figures typed here are the
 * configuration.
 *
 * The total must come to exactly 100%. The form says so as it is typed, and
 * the API refuses anything else regardless, so a stale page cannot save a
 * roster that does not add up.
 */
export function RosterEditor({
  rows,
  onChange,
  sanctionedAmount,
}: {
  rows: RosterDraftRow[];
  onChange: (rows: RosterDraftRow[]) => void;
  /** The loan's sanctioned amount, so each row can show what its share comes to. */
  sanctionedAmount: string;
}) {
  const { data: borrowers, isLoading } = useBorrowerLookup();
  const mode = modeOf(rows);
  const check = checkRoster(rows);
  const sanctioned = Number(sanctionedAmount) || 0;

  const primaryIndex = Math.max(
    0,
    rows.findIndex((r) => r.role === "PRIMARY"),
  );

  function setMode(next: LoanBorrowerMode) {
    if (next === mode) return;
    if (next === "INDIVIDUAL") {
      // Back to one borrower: the primary keeps the loan, whole.
      const primary = rows[primaryIndex] ?? { borrowerId: "", role: "PRIMARY" as const, sharePercent: "100" };
      onChange([{ ...primary, role: "PRIMARY", sharePercent: "100" }]);
      return;
    }
    // Into a joint loan: a second row, and the two split it evenly until the
    // user says otherwise.
    const shares = evenShares(2);
    onChange([
      { ...(rows[primaryIndex] ?? { borrowerId: "" }), role: "PRIMARY", sharePercent: shares[0]! },
      { borrowerId: "", role: "JOINT", sharePercent: shares[1]! },
    ]);
  }

  const patchRow = (index: number, patch: Partial<RosterDraftRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  function addRow() {
    onChange([...rows, { borrowerId: "", role: "JOINT", sharePercent: "0" }]);
  }

  function removeRow(index: number) {
    const left = rows.filter((_, i) => i !== index);
    if (left.length === 0) return;
    // Give the departing share back to the others in the ratio they already
    // stand in, so the roster still totals 100 without anyone's relative
    // position moving.
    const restated = rebalanceToFull(left.map((r) => ({ borrowerId: r.borrowerId, sharePercent: Number(r.sharePercent) || 0 })));
    onChange(
      left.map((r, i) => ({
        ...r,
        role: left.length === 1 ? "PRIMARY" : r.role,
        sharePercent: r.borrowerId ? String(restated[r.borrowerId] ?? (Number(r.sharePercent) || 0)) : evenShares(left.length)[i]!,
      })),
    );
  }

  function splitEvenly() {
    const shares = evenShares(rows.length);
    onChange(rows.map((row, i) => ({ ...row, sharePercent: shares[i]! })));
  }

  /** Borrowers not already on another row, so the same one cannot be picked twice. */
  const availableTo = (index: number) => {
    const taken = new Set(rows.filter((_, i) => i !== index).map((r) => r.borrowerId));
    return (borrowers ?? []).filter((b) => !taken.has(b.id));
  };

  return (
    <div className="flex flex-col gap-3">
      <fieldset>
        <legend className="mb-1 block text-xs font-medium text-slate-600">
          Borrowers on this loan<span className="text-red-500"> *</span>
        </legend>
        <div className="inline-flex overflow-hidden rounded-md border border-slate-300">
          {(
            [
              ["INDIVIDUAL", "Individual — one borrower"],
              ["JOINT", "Joint — several borrowers"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              onClick={() => setMode(value)}
              className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                mode === value ? "bg-slate-900 text-white" : "bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </fieldset>

      {mode === "INDIVIDUAL" ? (
        <SelectField
          label="Borrower"
          value={rows[0]?.borrowerId ?? ""}
          onChange={(e) => patchRow(0, { borrowerId: e.target.value })}
          required
        >
          <option value="">{isLoading ? "Loading borrowers..." : "Select a borrower"}</option>
          {(borrowers ?? []).map((b) => (
            <option key={b.id} value={b.id}>
              {b.name} ({b.borrowerCode})
            </option>
          ))}
        </SelectField>
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-slate-300 bg-white">
            <table className="min-w-full divide-y divide-slate-200 text-sm">
              <thead className="bg-slate-50">
                <tr>
                  <th scope="col" className="px-4 py-2.5 text-left text-xs font-semibold text-slate-600">Borrower</th>
                  <th scope="col" className="px-4 py-2.5 text-left text-xs font-semibold text-slate-600">Role</th>
                  <th scope="col" className="px-4 py-2.5 text-right text-xs font-semibold text-slate-600">Share %</th>
                  <th scope="col" className="px-4 py-2.5 text-right text-xs font-semibold text-slate-600">Allocated principal</th>
                  <th scope="col" className="px-4 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {rows.map((row, i) => (
                  <tr key={i}>
                    <td className="px-4 py-2 align-top">
                      <select
                        className="w-full min-w-48 rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                        value={row.borrowerId}
                        onChange={(e) => patchRow(i, { borrowerId: e.target.value })}
                        required
                        aria-label={`Borrower ${i + 1}`}
                      >
                        <option value="">{isLoading ? "Loading borrowers..." : "Select a borrower"}</option>
                        {availableTo(i).map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name} ({b.borrowerCode})
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="px-4 py-2 align-top">
                      {row.role === "PRIMARY" ? (
                        <span className="inline-flex items-center rounded-full bg-slate-900 px-2.5 py-0.5 text-xs font-medium text-white">
                          Primary
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="text-xs font-medium text-accent hover:underline"
                          onClick={() =>
                            onChange(rows.map((r, j) => ({ ...r, role: j === i ? "PRIMARY" : "JOINT" })))
                          }
                          title="Make this the primary borrower"
                        >
                          Joint — make primary
                        </button>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right align-top">
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="0.0001"
                        className="w-28 rounded-md border border-slate-300 px-2.5 py-1.5 text-right text-sm tabular-nums text-slate-900 focus:border-slate-500 focus:outline-none focus:ring-1 focus:ring-slate-500"
                        value={row.sharePercent}
                        onChange={(e) => patchRow(i, { sharePercent: e.target.value })}
                        aria-label={`Share for borrower ${i + 1}`}
                        required
                      />
                    </td>
                    <td className="px-4 py-2 text-right align-top tabular-nums text-slate-700">
                      {sanctioned > 0
                        ? formatCurrency(Math.round(((sanctioned * (Number(row.sharePercent) || 0)) / 100) * 100) / 100)
                        : "—"}
                    </td>
                    <td className="px-4 py-2 text-right align-top">
                      {rows.length > 1 && (
                        <Button type="button" variant="ghost" className="text-dr" onClick={() => removeRow(i)}>
                          Remove
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t-2 border-slate-300 bg-slate-50 font-semibold text-slate-900">
                <tr>
                  <td className="px-4 py-2.5" colSpan={2}>
                    Total
                  </td>
                  <td className={`px-4 py-2.5 text-right tabular-nums ${check.isExact ? "" : "text-dr"}`}>
                    {Number(check.totalPercent.toFixed(4))}%
                  </td>
                  <td className="px-4 py-2.5 text-right tabular-nums">
                    {sanctioned > 0 ? formatCurrency(sanctioned) : "—"}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={addRow}>
              Add a borrower
            </Button>
            <Button type="button" variant="ghost" onClick={splitEvenly}>
              Split evenly
            </Button>
          </div>
        </>
      )}

      {/* An unpicked borrower is already flagged by the field itself; only say
          what the field cannot, so the form is not scolding before it is filled. */}
      {check.problem && rows.every((r) => r.borrowerId) && <ErrorState message={check.problem} />}

      <p className="text-xs text-slate-500">
        The share decides how a disbursement is split and what balance each borrower accrues interest on. A receipt is
        always recorded against whoever actually paid, never divided by these shares.
      </p>
    </div>
  );
}
