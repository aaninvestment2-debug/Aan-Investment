import { useQuery } from "@tanstack/react-query";
import { Badge } from "../../../components/ui/Badge";
import { Panel } from "../../../components/ui/Facts";
import { MoneyStrip } from "../../../components/ui/MoneyStrip";
import { EmptyState, ErrorState, LoadingState } from "../../../components/ui/States";
import { ApiError } from "../../../lib/api";
import { formatAccrualMonth, formatCurrency, formatDate } from "../../../lib/format";
import { getSchedules } from "../../ledger/api";
import type { BorrowerSchedule } from "../../ledger/types";
import { listLoanBorrowers } from "../../loan-borrowers/api";
import { BorrowerScopeSelect, useBorrowerScope } from "../../loan-borrowers/components/BorrowerScope";
import type { LoanBorrower } from "../../loan-borrowers/types";

const STATUS_LABELS: Record<BorrowerSchedule["installments"][number]["status"], string> = {
  PAID: "Paid",
  PART_PAID: "Part paid",
  UNPAID: "Unpaid",
};

const STATUS_BADGE: Record<BorrowerSchedule["installments"][number]["status"], string> = {
  PAID: "SUCCESS",
  PART_PAID: "PARTIAL",
  UNPAID: "OPEN",
};

/** One borrower's obligations, month by month, with what is still outstanding on each. */
function ScheduleTable({ schedule, title, aside }: { schedule: BorrowerSchedule; title: string; aside?: string }) {
  if (schedule.installments.length === 0) {
    return (
      <Panel title={title} aside={aside ? <span className="text-sm text-slate-500">{aside}</span> : undefined}>
        <EmptyState message="Nothing has fallen due yet. A month's obligation appears once its interest is posted at month-end." />
      </Panel>
    );
  }

  return (
    <Panel title={title} aside={aside ? <span className="text-sm text-slate-500">{aside}</span> : undefined}>
      <div className="-mx-5 overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead>
            <tr>
              <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Month</th>
              <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Due date</th>
              <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Interest</th>
              <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">TDS</th>
              <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Installment</th>
              <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Paid</th>
              <th scope="col" className="px-5 py-2 text-right text-xs font-semibold text-slate-600">Remaining</th>
              <th scope="col" className="px-5 py-2 text-left text-xs font-semibold text-slate-600">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {schedule.installments.map((i) => (
              <tr key={i.month} className={i.isOverdue ? "bg-red-50/50" : undefined}>
                <td className="whitespace-nowrap px-5 py-2.5 font-medium text-slate-900">{formatAccrualMonth(i.month)}</td>
                <td className="whitespace-nowrap px-5 py-2.5 text-slate-700">
                  {formatDate(i.dueDate)}
                  {i.isOverdue && <span className="ml-2 text-xs font-medium text-dr">overdue</span>}
                </td>
                <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums text-slate-700">
                  {formatCurrency(i.grossInterest, 2)}
                </td>
                <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums text-slate-700">
                  {formatCurrency(i.tds, 2)}
                </td>
                <td className="whitespace-nowrap px-5 py-2.5 text-right font-medium tabular-nums text-slate-900">
                  {formatCurrency(i.amountDue, 2)}
                </td>
                <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums text-emerald-700">
                  {formatCurrency(i.amountPaid, 2)}
                </td>
                <td
                  className={`whitespace-nowrap px-5 py-2.5 text-right font-medium tabular-nums ${
                    i.amountRemaining > 0 ? "text-dr" : "text-slate-400"
                  }`}
                >
                  {formatCurrency(i.amountRemaining, 2)}
                </td>
                <td className="whitespace-nowrap px-5 py-2.5">
                  <Badge status={STATUS_BADGE[i.status]} label={STATUS_LABELS[i.status]} />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t-2 border-slate-200 font-semibold text-slate-900">
            <tr>
              <td className="px-5 py-2.5" colSpan={4}>
                Total
              </td>
              <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums">
                {formatCurrency(schedule.totalDue, 2)}
              </td>
              <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums">
                {formatCurrency(schedule.totalPaid, 2)}
              </td>
              <td className="whitespace-nowrap px-5 py-2.5 text-right tabular-nums">
                {formatCurrency(schedule.totalRemaining, 2)}
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </Panel>
  );
}

/**
 * What each borrower owes, month by month.
 *
 * There is no stored repayment schedule on this loan, and inventing one would
 * be a second source of truth for money the ledger already states. A month's
 * obligation IS its month-end interest journal, net of its TDS, and the
 * backend reads how receipts were appropriated against those months with the
 * same walk the ledger and the DPD grid use. So this list is read, never kept,
 * and cannot drift from the ledger it comes off.
 *
 * Payment is tied to whoever actually paid: one borrower settling a month says
 * nothing about another's, which is why each borrower has their own list and
 * the consolidated one is simply all of them together.
 */
export function LoanScheduleTab({ loanId }: { loanId: string }) {
  const [scope, setScope] = useBorrowerScope();

  const { data: borrowers } = useQuery({
    queryKey: ["loan-borrowers", loanId],
    queryFn: () => listLoanBorrowers(loanId),
  });

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["ledger-schedules", loanId],
    queryFn: () => getSchedules(loanId),
  });

  if (isLoading) return <LoadingState label="Loading schedule..." />;
  if (isError || !data) {
    return <ErrorState message={error instanceof ApiError ? error.message : "Could not load the schedule."} />;
  }

  const roster: LoanBorrower[] = borrowers ?? [];
  const nameOf = (borrowerId: string) =>
    roster.find((b) => b.borrowerId === borrowerId)?.borrowerName ?? "Borrower";
  const scopedSchedule = scope ? data.borrowers.find((b) => b.borrowerId === scope) : undefined;

  return (
    <div className="flex flex-col gap-6">
      {roster.length > 1 && (
        <BorrowerScopeSelect
          borrowers={roster}
          scope={scope}
          onChange={setScope}
          consolidatedLabel="Consolidated — the whole loan"
        />
      )}

      <MoneyStrip
        figures={[
          { label: "As at", value: formatDate(data.asOf) },
          {
            label: "Obligations raised",
            value: formatCurrency((scopedSchedule ?? data.consolidated).totalDue),
            note: "Interest after TDS",
          },
          { label: "Settled", value: formatCurrency((scopedSchedule ?? data.consolidated).totalPaid) },
          {
            label: "Still outstanding",
            value: formatCurrency((scopedSchedule ?? data.consolidated).totalRemaining),
            tone: (scopedSchedule ?? data.consolidated).totalRemaining > 0 ? "alert" : "muted",
          },
        ]}
      />

      {scope ? (
        scopedSchedule ? (
          <ScheduleTable
            schedule={scopedSchedule}
            title={`${nameOf(scope)}'s obligations`}
            aside="Their own months, settled by their own receipts"
          />
        ) : (
          <EmptyState message="This borrower has no obligations on the loan yet." />
        )
      ) : (
        <>
          <ScheduleTable
            schedule={data.consolidated}
            title="Consolidated"
            aside={roster.length > 1 ? "Every borrower's months together" : undefined}
          />
          {roster.length > 1 &&
            data.borrowers.map((schedule) => (
              <ScheduleTable
                key={schedule.borrowerId}
                schedule={schedule}
                title={`${nameOf(schedule.borrowerId)}'s obligations`}
                aside={`${Number(roster.find((b) => b.borrowerId === schedule.borrowerId)?.sharePercent ?? 0)}% of the loan`}
              />
            ))}
        </>
      )}
    </div>
  );
}
