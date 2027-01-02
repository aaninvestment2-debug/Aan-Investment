import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router-dom";
import { PageHeader } from "../../components/Layout";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { MoneyStrip, type MoneyFigure } from "../../components/ui/MoneyStrip";
import { Tabs, useTab, type TabDef } from "../../components/ui/Tabs";
import { ErrorState, LoadingState } from "../../components/ui/States";
import { ApiError } from "../../lib/api";
import { formatCurrency, formatDate } from "../../lib/format";
import { FIGURE } from "../../lib/glossary";
import { listPendingLoanIds } from "../change-requests/api";
import { deleteLoan, getLoan } from "./api";
import { LoanOverviewTab } from "./components/LoanOverviewTab";
import { LoanLedgerTab } from "./components/LoanLedgerTab";
import { LoanDpdTab } from "./components/LoanDpdTab";
import { LoanScheduleTab } from "./components/LoanScheduleTab";
import { LoanBorrowersPanel } from "../loan-borrowers/components/LoanBorrowersPanel";
import { LoanDocumentsTab } from "./components/LoanDocumentsTab";
import { LoanHistoryTab } from "./components/LoanHistoryTab";
import { InterestCalculationTab } from "../interest-statement/InterestCalculationTab";
import { LoanCollateral } from "../collateral/components/LoanCollateral";
import { GuarantorsSection } from "../guarantors/components/GuarantorsSection";
import type { Loan } from "./types";

type TabKey =
  | "overview"
  | "borrowers"
  | "ledger"
  | "interest"
  | "schedule"
  | "dpd"
  | "documents"
  | "collateral"
  | "guarantors"
  | "history";

const TABS: TabDef<TabKey>[] = [
  { key: "overview", label: "Overview" },
  { key: "borrowers", label: "Borrowers" },
  { key: "ledger", label: "Ledger" },
  { key: "interest", label: "Interest calculation" },
  { key: "schedule", label: "Schedule" },
  { key: "dpd", label: "DPD history" },
  { key: "documents", label: "Documents" },
  { key: "collateral", label: "Collateral" },
  { key: "guarantors", label: "Guarantors" },
  { key: "history", label: "Imported history" },
];

/**
 * Who the loan is for, in the page header: the primary borrower, and on a
 * joint loan every other borrower with the share they carry. Each links to
 * the borrower; the count links to the Borrowers tab, where the roster can be
 * changed.
 */
function BorrowerLine({ loan }: { loan: Loan }) {
  const roster = loan.borrowers ?? [];

  if (roster.length < 2) {
    return (
      <Link to={`/borrowers/${loan.borrowerId}`} className="font-medium text-accent hover:underline">
        {loan.borrowerName ?? "Borrower"}
      </Link>
    );
  }

  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-1">
      {roster.map((b, i) => (
        <span key={b.borrowerId} className="inline-flex items-baseline gap-1">
          {i > 0 && <span className="text-slate-300">·</span>}
          <Link to={`/borrowers/${b.borrowerId}`} className="font-medium text-accent hover:underline">
            {b.borrowerName}
          </Link>
          <span className="text-xs text-slate-500">
            {b.role === "PRIMARY" ? "primary" : "joint"} {Number(b.sharePercent)}%
          </span>
        </span>
      ))}
    </span>
  );
}

/** The loan's headline figures — the same seven, in the same words, on every tab. */
function loanFigures(loan: Loan): MoneyFigure[] {
  const s = loan.snapshot;
  const accrual = loan.interestAccrual ?? null;
  const isOverdue = s.amountOverdue > 0;
  return [
    { label: FIGURE.disbursed, value: formatCurrency(s.totalDisbursed), note: s.firstDisbursementDate ? `First on ${formatDate(s.firstDisbursementDate)}` : "Nothing yet" },
    { label: FIGURE.received, value: formatCurrency(s.totalReceived), note: s.lastReceiptDate ? `Last on ${formatDate(s.lastReceiptDate)}` : "Nothing yet" },
    { label: FIGURE.principalOutstanding, value: formatCurrency(s.principalOutstanding) },
    {
      label: FIGURE.interestAccrued,
      value: accrual ? formatCurrency(accrual.interestAccruedTillToday) : "—",
      tone: accrual ? "default" : "muted",
      note: accrual ? `Earned to ${formatDate(accrual.asOf)}, before TDS` : "Not available",
    },
    { label: FIGURE.interestDue, value: formatCurrency(s.interestOutstanding), note: "After TDS" },
    { label: FIGURE.totalPayable, value: formatCurrency(s.totalPayable), note: "Principal + interest due" },
    {
      label: FIGURE.overdue,
      value: formatCurrency(s.amountOverdue),
      tone: isOverdue ? "alert" : "muted",
      note: isOverdue
        ? `${s.dpd} days past due`
        : s.dpd > 0
          ? `Cleared — ran ${s.dpd} days late this month`
          : "Nothing overdue",
    },
  ];
}

/**
 * One loan, everything about it on one page: the headline figures always in
 * view at the top, and its ledger, DPD history, documents, collateral,
 * guarantors and imported history as tabs below.
 */
export function LoanPage() {
  const { id } = useParams<{ id: string }>();
  const loanId = id!;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [tab, setTab] = useTab(TABS);

  const { data: loan, isLoading, isError, error } = useQuery({
    queryKey: ["loan", loanId],
    queryFn: () => getLoan(loanId),
  });

  const { data: pendingLoanIds } = useQuery({
    queryKey: ["change-requests", "pending-loan-ids"],
    queryFn: listPendingLoanIds,
  });
  const hasPendingApproval = (pendingLoanIds ?? []).includes(loanId);

  const remove = useMutation({
    mutationFn: () => deleteLoan(loanId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["loans"] });
      queryClient.invalidateQueries({ queryKey: ["lookup"] });
      navigate("/loans");
    },
  });

  if (isLoading) return <LoadingState label="Loading loan..." />;
  if (isError || !loan) {
    return <ErrorState message={error instanceof ApiError ? error.message : "Could not load this loan."} />;
  }

  return (
    <div>
      <PageHeader
        back={{ to: "/loans", label: "All loans" }}
        title={loan.loanAccountNumber}
        meta={
          <>
            <Badge status={loan.classification} />
            <Badge status={loan.status} />
            {hasPendingApproval && <Badge status="PENDING" label="Approval pending" />}
            {(loan.borrowers?.length ?? 1) > 1 && (
              <Badge status="OPEN" label={`Joint · ${loan.borrowers!.length} borrowers`} />
            )}
          </>
        }
        description={
          <>
            <BorrowerLine loan={loan} />
            {loan.nextDueDate && (
              <span className="ml-4 text-slate-500">
                {FIGURE.nextDue} {formatDate(loan.nextDueDate)}
              </span>
            )}
          </>
        }
        actions={
          <>
            <Link to={`/loans/${loanId}/edit`}>
              <Button variant="secondary">Edit loan</Button>
            </Link>
            <Button
              variant="ghost"
              className="text-dr"
              disabled={remove.isPending}
              onClick={() => {
                if (window.confirm(`Delete loan ${loan.loanAccountNumber}? It will disappear from every list.`)) {
                  remove.mutate();
                }
              }}
            >
              Delete
            </Button>
          </>
        }
      />

      {remove.isError && (
        <div className="mb-4">
          <ErrorState message={remove.error instanceof Error ? remove.error.message : "Could not delete the loan."} />
        </div>
      )}

      <div className="mb-6">
        <MoneyStrip figures={loanFigures(loan)} />
      </div>

      <Tabs tabs={TABS} active={tab} onChange={setTab} />

      {tab === "overview" && <LoanOverviewTab loan={loan} />}
      {tab === "borrowers" && <LoanBorrowersPanel loanId={loanId} />}
      {tab === "ledger" && <LoanLedgerTab loanId={loanId} />}
      {tab === "interest" && <InterestCalculationTab loanId={loanId} />}
      {tab === "schedule" && <LoanScheduleTab loanId={loanId} />}
      {tab === "dpd" && <LoanDpdTab loanId={loanId} />}
      {tab === "documents" && <LoanDocumentsTab loanId={loanId} />}
      {tab === "collateral" && <LoanCollateral loanId={loanId} isUnsecured={loan.loanType === "UNSECURED"} />}
      {tab === "guarantors" && <GuarantorsSection loanId={loanId} />}
      {tab === "history" && <LoanHistoryTab loan={loan} />}
    </div>
  );
}
