import { useQuery } from "@tanstack/react-query";
import { getDpdHistory } from "../../ledger/api";
import { DpdHistoryTable } from "../../ledger/components/DpdHistoryTable";
import { listLoanBorrowers } from "../../loan-borrowers/api";
import { BorrowerScopeSelect, useBorrowerScope } from "../../loan-borrowers/components/BorrowerScope";

/**
 * Days past due for every month of the loan's life, read off its ledger.
 *
 * Each month shows the highest DPD it reached, not its position at month end,
 * so interest paid four days late still reads 4 once it is settled.
 *
 * On a joint loan each borrower is measured on their own: their own interest
 * obligations, their own receipts against them. One borrower paying does not
 * make another current, and a part payment reduces what is owed without
 * resetting the days — the count only goes back to zero when every overdue
 * obligation of theirs is cleared.
 */
export function LoanDpdTab({ loanId }: { loanId: string }) {
  const [scope, setScope] = useBorrowerScope();

  const { data: borrowers } = useQuery({
    queryKey: ["loan-borrowers", loanId],
    queryFn: () => listLoanBorrowers(loanId),
  });

  const { data, isLoading, error } = useQuery({
    queryKey: ["ledger-dpd", loanId, scope],
    queryFn: () => getDpdHistory(loanId, scope),
  });

  const roster = borrowers ?? [];
  const scopedBorrower = scope ? (roster.find((b) => b.borrowerId === scope) ?? null) : null;

  return (
    <div className="flex flex-col gap-4">
      {roster.length > 1 && (
        <BorrowerScopeSelect
          borrowers={roster}
          scope={scope}
          onChange={setScope}
          consolidatedLabel="Consolidated — the whole loan"
        />
      )}

      {scopedBorrower && (
        <p className="text-xs text-slate-500">
          {scopedBorrower.borrowerName}'s own days past due, on their obligations and their receipts alone.
        </p>
      )}

      <DpdHistoryTable grid={data} isLoading={isLoading} error={error} />
    </div>
  );
}
