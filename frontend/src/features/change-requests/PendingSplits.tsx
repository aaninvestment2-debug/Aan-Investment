import { useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/ui/Button";
import { Table, type Column } from "../../components/ui/Table";
import { ErrorState } from "../../components/ui/States";
import { formatCurrency, formatDate } from "../../lib/format";
import { getPendingSplits } from "../ledger/api";
import { SplitForm } from "../ledger/components/SplitForm";
import type { PendingSplit } from "../ledger/types";

/** Money received beyond the interest due that nobody has approved yet, on every loan. */
export function PendingSplits() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<PendingSplit | null>(null);
  const { data, isError } = useQuery({ queryKey: ["pending-splits"], queryFn: getPendingSplits });

  if (isError) return <ErrorState message="Could not load the money waiting for approval." />;
  if (!data || data.length === 0) return null;

  const columns: Column<PendingSplit>[] = [
    {
      key: "loan",
      header: "Loan",
      render: (r) => (
        <Link to={`/loans/${r.loanId}?tab=ledger`} className="text-accent hover:underline">
          {r.loanAccountNumber}
        </Link>
      ),
    },
    { key: "borrower", header: "Borrower", render: (r) => r.borrowerName },
    { key: "date", header: "Date", render: (r) => formatDate(r.entryDate) },
    { key: "vchNo", header: "Vch No.", render: (r) => r.vchNo },
    { key: "amount", header: "Amount", render: (r) => formatCurrency(r.amount, 2) },
    {
      key: "actions",
      header: "",
      render: (r) => (
        <Button variant="secondary" onClick={() => setOpen(r)}>
          Decide
        </Button>
      ),
      className: "text-right",
    },
  ];

  return (
    <section className="mb-6 flex flex-col gap-3">
      <h2 className="text-base font-semibold text-slate-900">Money beyond interest due ({data.length})</h2>
      {open && (
        <SplitForm
          key={open.entryId}
          loanId={open.loanId}
          entryId={open.entryId}
          title={`${open.loanAccountNumber} · Vch No. ${open.vchNo}`}
          amount={open.amount}
          onSaved={() => {
            setOpen(null);
            void queryClient.invalidateQueries();
          }}
          onCancel={() => setOpen(null)}
        />
      )}
      <Table columns={columns} rows={data} rowKey={(r) => r.entryId} />
    </section>
  );
}
