import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/ui/Button";
import { Panel } from "../../components/ui/Facts";
import { MoneyStrip } from "../../components/ui/MoneyStrip";
import { EmptyState, ErrorState, LoadingState } from "../../components/ui/States";
import { formatCurrency, formatDate } from "../../lib/format";
import { getInterestStatement, type Period, type Receipt, type StatementResponse } from "./api";

const money = (n: number) => formatCurrency(n, 2);
const th = "px-3 py-2 text-xs font-semibold text-slate-600";
const td = "whitespace-nowrap px-3 py-2";
const control = "rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900";

/** The working behind one period: every stretch of days over which nothing changed. */
function Working({ period }: { period: Period }) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left">
          <th className={th}>From – to</th>
          <th className={`${th} text-right`}>Days</th>
          <th className={`${th} text-right`}>Principal</th>
          <th className={`${th} text-right`}>Rate</th>
          <th className={th}>Working</th>
          <th className={`${th} text-right`}>Interest</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {period.segments.map((s) => (
          <tr key={s.from}>
            <td className={td}>
              {formatDate(s.from)} – {formatDate(s.to)}
            </td>
            <td className={`${td} text-right`}>{s.days}</td>
            <td className={`${td} text-right`}>{money(s.principal)}</td>
            <td className={`${td} text-right`}>{s.annualRate}%</td>
            <td className="px-3 py-2 text-slate-600">{s.formula}</td>
            <td className={`${td} text-right font-medium`}>{money(s.interest)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function PeriodTable({ periods, onPrint }: { periods: Period[]; onPrint: (p: Period) => void }) {
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div className="-mx-5 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left">
            <th className={th}>Period</th>
            <th className={`${th} text-right`}>Should be charged</th>
            <th className={`${th} text-right`}>Charged in books</th>
            <th className={`${th} text-right`}>Difference</th>
            <th className={th} />
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {periods.map((p) => {
            const differs = p.difference !== null && Math.abs(p.difference) >= 1;
            return (
              <Fragment key={p.start}>
                <tr className={differs ? "bg-red-50/60" : undefined}>
                  <td className={`${td} font-medium`}>{p.label}</td>
                  <td className={`${td} text-right`}>
                    <button
                      type="button"
                      className="font-medium text-accent underline"
                      aria-expanded={open === p.start}
                      onClick={() => setOpen(open === p.start ? null : p.start)}
                    >
                      {money(p.calculated)}
                    </button>
                  </td>
                  <td className={`${td} text-right`}>
                    {money(p.booked)}
                    {p.bookedByApp > 0 && <div className="text-xs text-slate-500">{money(p.bookedByApp)} auto-posted</div>}
                  </td>
                  <td className={`${td} text-right ${differs ? "font-semibold text-dr" : "text-slate-500"}`}>
                    {p.difference === null ? "—" : differs ? `${money(Math.abs(p.difference))} ${p.difference > 0 ? "over" : "short"}` : "Matches"}
                  </td>
                  <td className={`${td} text-right`}>
                    <button type="button" className="text-accent hover:underline" onClick={() => onPrint(p)}>
                      Statement
                    </button>
                  </td>
                </tr>
                {open === p.start && (
                  <tr>
                    <td colSpan={5} className="bg-slate-50 px-3 py-2">
                      <Working period={p} />
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Marks how much of each receipt repaid principal. Kept on screen only — nothing is saved. */
function ReceiptMarks({ receipts, onChange }: { receipts: Receipt[]; onChange: (id: string, part: number) => void }) {
  return (
    <details className="rounded-lg border border-slate-200 bg-white px-5 py-3">
      <summary className="cursor-pointer text-sm font-semibold text-slate-900">
        Principal repayments — {receipts.filter((r) => r.principalPart > 0).length} of {receipts.length} receipts marked
      </summary>
      <p className="py-2 text-sm text-slate-500">
        Every receipt counts as interest unless you enter the part that repaid principal. This is not saved and changes
        nothing in the ledger.
      </p>
      <table className="w-full text-sm">
        <tbody className="divide-y divide-slate-100">
          {receipts.map((r) => (
            <tr key={r.id}>
              <td className={td}>{formatDate(r.date)}</td>
              <td className="px-3 py-2 text-slate-500">{r.narration}</td>
              <td className={`${td} text-right`}>{money(r.amount)}</td>
              <td className={`${td} text-right`}>
                <input
                  type="number"
                  min="0"
                  max={r.amount}
                  step="0.01"
                  aria-label={`Principal part of the receipt of ${formatDate(r.date)}`}
                  placeholder="0"
                  className={`${control} w-36 text-right`}
                  defaultValue={r.principalPart || ""}
                  onBlur={(e) => onChange(r.id, Math.min(Math.max(Number(e.target.value) || 0, 0), r.amount))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** The borrower's copy: one period, printed or saved as PDF from the browser. Rendered outside the app shell. */
function PrintableStatement({ data, period, onClose }: { data: StatementResponse; period: Period; onClose: () => void }) {
  const upTo = period.status === "CURRENT" ? data.statement!.asOf : period.end;
  return createPortal(
    <div className="statement-sheet fixed inset-0 z-50 overflow-auto bg-white p-8">
      <style>{"@media print { #root { display: none } .statement-sheet { position: static !important } .no-print { display: none } }"}</style>
      <div className="no-print mb-6 flex gap-3">
        <Button onClick={() => window.print()}>Print / Save as PDF</Button>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
      <h1 className="text-lg font-semibold">Aan Finance &amp; Investment Private Limited</h1>
      <h2 className="text-base">Interest calculation statement — {period.label}</h2>
      <p className="my-3 text-sm">
        Borrower: <strong>{data.borrowerName}</strong>
        <br />
        Loan account: <strong>{data.loanAccountNumber}</strong>
        <br />
        Interest from {formatDate(period.segments[0]?.from)} to {formatDate(upTo)}
      </p>
      <Working period={period} />
      <table className="ml-auto mt-4 text-sm">
        <tbody>
          <tr>
            <td className={td}>Interest</td>
            <td className={`${td} text-right`}>{money(period.calculated)}</td>
          </tr>
          <tr>
            <td className={td}>Less: TDS</td>
            <td className={`${td} text-right`}>{money(period.tds)}</td>
          </tr>
          <tr className="border-t-2 border-slate-400 font-semibold">
            <td className={td}>Net interest for the period</td>
            <td className={`${td} text-right`}>{money(period.calculated - period.tds)}</td>
          </tr>
        </tbody>
      </table>
      <p className="mt-6 text-xs text-slate-500">
        This statement covers interest for this period only. It does not show payments received or earlier balances.
      </p>
    </div>,
    document.body,
  );
}

export function InterestCalculationTab({ loanId }: { loanId: string }) {
  const [frequency, setFrequency] = useState("QUARTERLY");
  const [method, setMethod] = useState("LOAN_BASIS");
  const [asOf, setAsOf] = useState("");
  const [borrowerId, setBorrowerId] = useState("");
  const [marks, setMarks] = useState<Record<string, number>>({});
  const [printing, setPrinting] = useState<string | null>(null);

  const principal = Object.entries(marks)
    .filter(([, part]) => part > 0)
    .map(([id, part]) => `${id}:${part.toFixed(2)}`)
    .join(",");
  const params = { frequency, method, asOf, borrowerId, principal };

  const { data, isLoading, error } = useQuery({
    queryKey: ["interest-statement", loanId, params],
    queryFn: () => getInterestStatement(loanId, params),
    placeholderData: keepPreviousData,
  });

  if (isLoading) return <LoadingState label="Calculating interest..." />;
  if (error || !data) return <ErrorState message={error?.message ?? "Could not calculate interest."} />;

  const s = data.statement;
  const past = s?.periods.filter((p) => p.status === "PAST") ?? [];
  const current = s?.periods.find((p) => p.status === "CURRENT");
  const next = s?.periods.find((p) => p.status === "NEXT");
  const printPeriod = s?.periods.find((p) => p.start === printing);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end gap-4 text-xs font-medium text-slate-500">
        <label className="flex flex-col gap-1">
          Period
          <select className={control} value={frequency} onChange={(e) => setFrequency(e.target.value)}>
            <option value="QUARTERLY">Quarterly (April–March year)</option>
            <option value="MONTHLY">Monthly</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Formula
          <select className={control} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="LOAN_BASIS">Loan's own formula</option>
            <option value="ACTUAL_365">Principal × yearly rate × days ÷ 365</option>
            <option value="ACTUAL_360">Principal × yearly rate × days ÷ 360</option>
            <option value="MONTHLY_30">Principal × monthly rate × days ÷ 30</option>
            <option value="CALENDAR_MONTH">Full month = principal × yearly rate ÷ 12</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          Calculate up to
          <input type="date" className={control} value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </label>
        {data.borrowers.length > 1 && (
          <label className="flex flex-col gap-1">
            Borrower
            <select
              className={control}
              value={data.borrowerId ?? ""}
              onChange={(e) => {
                setBorrowerId(e.target.value);
                setMarks({});
              }}
            >
              {data.borrowers.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <p className="text-sm text-slate-500">
        Worked out from the loan's terms for checking. Simple interest. It does not change the ledger, so its figures can
        differ from the totals above.
      </p>

      {data.blocked && <ErrorState message={data.blocked} />}
      {s && s.periods.length === 0 && <EmptyState message="Nothing has been disbursed yet." />}

      {s && s.periods.length > 0 && (
        <>
          <ReceiptMarks
            key={data.borrowerId}
            receipts={s.receipts}
            onChange={(id, part) => setMarks((m) => ({ ...m, [id]: part }))}
          />

          <Panel title="Past interest" aside={<span className="text-sm text-slate-500">Click an amount to see the working</span>}>
            {past.length ? <PeriodTable periods={past} onPrint={(p) => setPrinting(p.start)} /> : <EmptyState message="No period has ended yet." />}
          </Panel>

          {current && (
            <Panel title={`Current interest — as of ${formatDate(s.asOf)}`}>
              <div className="flex flex-col gap-4">
                <MoneyStrip
                  figures={[
                    { label: "Accumulated to date", value: money(s.totals.calculatedToDate), note: "All periods, before TDS" },
                    { label: "TDS in books", value: money(s.totals.tdsBooked), note: `Loan terms: ${money(s.totals.tdsPerTerms)}` },
                    { label: "Interest received", value: money(s.totals.interestReceived) },
                    s.totals.outstanding >= 0
                      ? { label: "Outstanding", value: money(s.totals.outstanding), note: "Includes this unfinished period" }
                      : { label: "Received in advance", value: money(-s.totals.outstanding) },
                  ]}
                />
                <PeriodTable periods={[current]} onPrint={(p) => setPrinting(p.start)} />
                <p className="text-sm text-slate-500">
                  Full period, if nothing changes: {money(current.fullPeriod ?? 0)}. Principal now: {money(s.principal)}.
                </p>
              </div>
            </Panel>
          )}

          {next && (
            <Panel title={`Upcoming interest — ${next.label}`} aside={<span className="text-sm text-slate-500">Estimate</span>}>
              {data.maturityDate && next.start > data.maturityDate && (
                <p className="pb-2 text-sm font-medium text-dr">
                  This period starts after the loan matures on {formatDate(data.maturityDate)}.
                </p>
              )}
              <p className="pb-2 text-sm">
                {money(next.calculated)} interest, less {money(next.tds)} TDS = {money(next.calculated - next.tds)}
              </p>
              <div className="-mx-5 overflow-x-auto">
                <Working period={next} />
              </div>
            </Panel>
          )}
        </>
      )}

      {printPeriod && <PrintableStatement data={data} period={printPeriod} onClose={() => setPrinting(null)} />}
    </div>
  );
}
