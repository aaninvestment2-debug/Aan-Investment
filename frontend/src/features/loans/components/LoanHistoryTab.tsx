import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/ui/Button";
import { MoneyStrip } from "../../../components/ui/MoneyStrip";
import { ErrorState, LoadingState, SuccessState } from "../../../components/ui/States";
import { ApiError } from "../../../lib/api";
import { formatAccrualMonth, formatCurrency, formatDate } from "../../../lib/format";
import { FIGURE } from "../../../lib/glossary";
import { getImportFileUrl, listImports, postImports, previewImports, removeImport, uploadWorkbook } from "../../get-kpi/api";
import { ImportPanel } from "../../get-kpi/components/ImportPanel";
import { KpiLedgerSection } from "../../get-kpi/components/KpiLedgerSection";
import type { AnalyzedRow, ImportPreview, ImportSheetPayload, ParsedSheet, UploadedWorkbook } from "../../get-kpi/types";
import type { Loan } from "../types";

const KIND_LABEL: Record<NonNullable<AnalyzedRow["kind"]>, string> = {
  PAYMENT: "Disbursement",
  RECEIPT: "Receipt",
  JOURNAL_INTEREST: "Interest",
  JOURNAL_TDS: "TDS",
};

const KIND_CLASS: Record<NonNullable<AnalyzedRow["kind"]>, string> = {
  PAYMENT: "text-dr",
  RECEIPT: "text-cr",
  JOURNAL_INTEREST: "text-slate-700",
  JOURNAL_TDS: "text-slate-700",
};

/** A borrower on the loan — someone a sheet can go to. */
interface Party {
  borrowerId: string;
  name: string;
}

/** The loan's borrowers, primary first. A loan read without its roster is its own primary. */
function partiesOf(loan: Loan): Party[] {
  const roster = [...(loan.borrowers ?? [])].sort((a, b) => (a.role === "PRIMARY" ? -1 : b.role === "PRIMARY" ? 1 : 0));
  return roster.length > 0
    ? roster.map((b) => ({ borrowerId: b.borrowerId, name: b.borrowerName }))
    : [{ borrowerId: loan.borrowerId, name: loan.borrowerName ?? "Borrower" }];
}

/** Lower-case words of a name, without company suffixes, for matching a sheet heading to a borrower. */
function nameWords(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !["pvt", "private", "ltd", "limited", "llp", "the", "and", "p"].includes(w));
}

/** True when the sheet's heading names this borrower — every word of their name appears in it. */
function namesBorrower(sheet: ParsedSheet, name: string): boolean {
  const words = nameWords(name);
  const metaWords = new Set(nameWords(sheet.meta ?? ""));
  return words.length > 0 && words.every((w) => metaWords.has(w));
}

/** Whose sheet this is, when it can be told: the one borrower its heading names, or the only borrower there is. */
function guessBorrower(sheet: ParsedSheet, parties: Party[]): string {
  const named = parties.filter((p) => namesBorrower(sheet, p.name));
  if (named.length === 1) return named[0]!.borrowerId;
  return parties.length === 1 ? parties[0]!.borrowerId : "";
}

/** True when the sheet's heading names any borrower on the loan, or the loan's number — likely this loan's. */
function belongsToLoan(sheet: ParsedSheet, loan: Loan, parties: Party[]): boolean {
  const meta = (sheet.meta ?? "").toLowerCase();
  return parties.some((p) => namesBorrower(sheet, p.name)) || (!!loan.loanAccountNumber && meta.includes(loan.loanAccountNumber.toLowerCase()));
}

/** Sheets in date order — a borrower's years, oldest first — so each opening balance meets the year before. */
function inDateOrder(sheets: ParsedSheet[]): ParsedSheet[] {
  return [...sheets].sort((a, b) => (a.firstDate ?? "9999").localeCompare(b.firstDate ?? "9999"));
}

/** One borrower's sheets as one history: their rows end to end, each row naming its sheet. */
function toPayload(workbook: UploadedWorkbook, sheets: ParsedSheet[], borrowerId: string): ImportSheetPayload {
  return {
    fileName: workbook.fileName,
    sheetName: sheets.map((s) => s.name).join(", ").slice(0, 255),
    meta: sheets[0]?.meta ?? null,
    storagePath: workbook.storagePath,
    rows: sheets.flatMap((s) => s.rows.map((row) => ({ ...row, sheetName: s.name }))),
    borrowerId,
  };
}

/**
 * The loan's history from before it was kept here. Upload the client's
 * ledger workbook and tick the sheets to import. Every sheet goes to a
 * borrower — guessed from the name in its heading, changeable — and a
 * borrower's sheets are joined in date order (several years of one ledger).
 * On a joint loan, each borrower's history goes into their own ledger. Every
 * row is checked against the sheets' own balances, then everything posts
 * together, or nothing does. The original workbook is kept for download.
 */
export function LoanHistoryTab({ loan }: { loan: Loan }) {
  const queryClient = useQueryClient();
  const parties = partiesOf(loan);
  const isJoint = parties.length > 1;
  const nameOf = (borrowerId: string) => parties.find((p) => p.borrowerId === borrowerId)?.name ?? "Unknown borrower";

  const [workbook, setWorkbook] = useState<UploadedWorkbook | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  /** Sheet name → the borrower it goes to ("" = not chosen yet). */
  const [assigned, setAssigned] = useState<Record<string, string>>({});
  const [isUploading, setIsUploading] = useState(false);
  const [posted, setPosted] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const imports = useQuery({ queryKey: ["ledger-imports", loan.id], queryFn: () => listImports(loan.id) });

  const sheets = workbook?.sheets ?? [];
  const chosenSheets = sheets.filter((s) => selected.includes(s.name));
  const unassigned = chosenSheets.filter((s) => !assigned[s.name]);

  // One history per borrower: their ticked sheets, oldest first.
  const groups = parties
    .map((p) => ({ borrowerId: p.borrowerId, sheets: inDateOrder(chosenSheets.filter((s) => assigned[s.name] === p.borrowerId)) }))
    .filter((g) => g.sheets.length > 0);
  const histories = workbook ? groups.map((g) => toPayload(workbook, g.sheets, g.borrowerId)) : [];
  const ready = !!workbook && chosenSheets.length > 0 && unassigned.length === 0;

  // Keyed by the upload itself (a new storage path per upload), so re-uploading a
  // corrected file under the same name is checked afresh, never served from cache.
  const preview = useQuery({
    queryKey: ["ledger-import-preview", loan.id, workbook?.storagePath, groups.map((g) => [g.borrowerId, g.sheets.map((s) => s.name)])],
    queryFn: () => previewImports(loan.id, histories),
    enabled: ready,
    staleTime: Infinity,
  });

  function toggle(name: string) {
    setSelected((cur) => (cur.includes(name) ? cur.filter((n) => n !== name) : [...cur, name]));
  }

  function discard() {
    setWorkbook(null);
    setSelected([]);
    setAssigned({});
  }

  /** Everything posting or removing history changes: the ledger, the loan's figures, every list. */
  function refreshAll() {
    for (const queryKey of [
      ["ledger-imports", loan.id],
      ["kpi-ledger", loan.id],
      ["ledger", loan.id],
      ["ledger-dpd", loan.id],
      ["loan", loan.id],
      ["loans"],
      ["lookup"],
      ["dashboard-summary"],
    ]) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }

  const post = useMutation({
    mutationFn: () => postImports(loan.id, histories),
    onSuccess: ({ result, pendingChangeRequest }) => {
      const who = groups.map((g) => nameOf(g.borrowerId)).join(" and ");
      if (result) {
        setPosted(
          `Posted into ${who}'s ledger${groups.length > 1 ? "s" : ""}. ${result.lockedEntryCount} entries are locked — they keep exactly the figures the sheets stated, and cannot be edited or deleted.` +
            (result.loanStatus === "CLOSED" ? " The history pays the loan off, so it is now closed." : ""),
        );
      } else if (pendingChangeRequest) {
        setPosted(`The history for ${who} has been sent to an admin for approval. It will appear under Posted history once it is approved.`);
      }
      discard();
      refreshAll();
    },
  });

  const remove = useMutation({
    mutationFn: (importId: string) => removeImport(loan.id, importId),
    onSuccess: ({ pendingChangeRequest }) => {
      setPosted(pendingChangeRequest ? "The removal has been sent to an admin for approval. The history stays until it is approved." : null);
      refreshAll();
    },
  });

  async function download(importId: string) {
    setDownloadError(null);
    try {
      window.location.assign(await getImportFileUrl(loan.id, importId));
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : "Could not download the file.");
    }
  }

  async function handleFile(file: File) {
    setPosted(null);
    post.reset();
    setIsUploading(true);
    try {
      const uploaded = await uploadWorkbook(loan.id, file);
      setWorkbook(uploaded);
      // Each sheet goes to the borrower its heading names (or the only one there is).
      setAssigned(Object.fromEntries(uploaded.sheets.map((s) => [s.name, guessBorrower(s, parties)])));
      // Pre-tick this loan's sheets; a lone sheet is ticked as is.
      setSelected(
        uploaded.sheets.length === 1
          ? [uploaded.sheets[0]!.name]
          : uploaded.sheets.filter((s) => belongsToLoan(s, loan, parties)).map((s) => s.name),
      );
    } finally {
      setIsUploading(false);
    }
  }

  const blocked = preview.data?.some((p) => !p.canPost) ?? true;

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Import history</h2>
          <p className="text-sm text-slate-500">
            Upload the client&apos;s ledger workbook and tick the sheets to import.
            {isJoint
              ? " Each sheet goes to the borrower it belongs to — every borrower keeps their own ledger. Several years of the same borrower are joined, oldest first."
              : " Several years can be posted together, oldest first."}
          </p>
        </div>

        <ImportPanel onImport={handleFile} isImporting={isUploading} />
        {posted && <SuccessState message={posted} />}

        {sheets.length > 0 && (
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                {sheets.length === 1 ? "Sheet in the file" : `${sheets.length} sheets in the file (${selected.length} ticked)`}
              </h3>
              {sheets.length > 1 && (
                <div className="flex gap-2">
                  <Button variant="ghost" onClick={() => setSelected(sheets.map((s) => s.name))}>
                    Select all
                  </Button>
                  <Button variant="ghost" onClick={() => setSelected([])} disabled={selected.length === 0}>
                    Clear
                  </Button>
                </div>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {sheets.map((s) => {
                const isChosen = selected.includes(s.name);
                const to = assigned[s.name] ?? "";
                const named = !!to && namesBorrower(s, nameOf(to));
                return (
                  <div
                    key={s.name}
                    className={`rounded-lg border bg-white p-4 transition-colors ${
                      isChosen ? "border-accent ring-2 ring-accent/30" : "border-slate-200"
                    }`}
                  >
                    <label className="flex cursor-pointer items-baseline justify-between gap-3">
                      <span className="flex items-center gap-2 font-semibold text-slate-900">
                        <input type="checkbox" className="h-4 w-4" checked={isChosen} onChange={() => toggle(s.name)} />
                        {s.name}
                      </span>
                      <span className="text-xs text-slate-500">
                        {s.firstDate ? `from ${formatDate(s.firstDate)} · ` : ""}
                        {s.rows.length} rows
                      </span>
                    </label>
                    <p className="mt-1 line-clamp-3 text-sm text-slate-600">{s.meta ?? "No heading above the columns."}</p>
                    {isJoint && (
                      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-medium text-slate-700">Goes to</span>
                        <select
                          className="rounded border border-slate-300 px-2 py-1 text-sm"
                          value={to}
                          onChange={(e) => setAssigned((cur) => ({ ...cur, [s.name]: e.target.value }))}
                        >
                          <option value="">Choose a borrower…</option>
                          {parties.map((p) => (
                            <option key={p.borrowerId} value={p.borrowerId}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        {to && named && <span className="font-medium text-cr">✓ matched by name</span>}
                        {to && !named && <span className="font-medium text-amber-700">Heading doesn&apos;t name them — check</span>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {workbook && sheets.length > 1 && chosenSheets.length === 0 && (
          <p className="text-sm text-slate-500">Tick at least one sheet to check it.</p>
        )}
        {unassigned.length > 0 && (
          <p className="text-sm font-medium text-amber-700">
            Choose who {unassigned.map((s) => s.name).join(", ")} belong{unassigned.length === 1 ? "s" : ""} to.
          </p>
        )}
        {ready && preview.isLoading && <LoadingState label="Checking every row against the sheets..." />}
        {ready && preview.isError && (
          <ErrorState message={preview.error instanceof ApiError ? preview.error.message : "Could not check the sheets."} />
        )}
        {ready && preview.data && (
          <div className="flex flex-col gap-8">
            {preview.data.map((p, i) => (
              <PreviewPanel
                key={p.borrowerId}
                preview={p}
                title={`${nameOf(p.borrowerId)} — ${groups[i]?.sheets.map((s) => s.name).join(" + ") ?? ""}`}
              />
            ))}
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => post.mutate()} disabled={blocked || post.isPending}>
                {post.isPending
                  ? "Posting…"
                  : groups.length > 1
                    ? `Post ${groups.length} histories to ${loan.loanAccountNumber}`
                    : `Post to ${loan.loanAccountNumber}'s ledger`}
              </Button>
              <Button variant="ghost" onClick={discard} disabled={post.isPending}>
                Discard
              </Button>
            </div>
            {post.isError && <ErrorState message={post.error instanceof Error ? post.error.message : "Could not post the sheets."} />}
          </div>
        )}
      </section>

      <section>
        <h2 className="mb-3 text-lg font-semibold text-slate-900">Posted history</h2>
        {imports.isLoading && <LoadingState label="Loading..." />}
        {imports.data && imports.data.length === 0 && (
          <p className="rounded-lg border border-slate-200 bg-white px-5 py-4 text-sm text-slate-600">
            No history has been posted to this loan yet.
          </p>
        )}
        {remove.isError && (
          <div className="mb-3">
            <ErrorState message={remove.error instanceof Error ? remove.error.message : "Could not remove the import."} />
          </div>
        )}
        {downloadError && (
          <div className="mb-3">
            <ErrorState message={downloadError} />
          </div>
        )}
        <div className="flex flex-col gap-3">
          {imports.data?.map((imp) => (
            <div key={imp.id} className="flex flex-wrap items-start justify-between gap-4 rounded-lg border border-slate-200 bg-white px-5 py-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-900">
                  {isJoint && imp.borrowerName && <span>{imp.borrowerName} ·</span>}
                  {formatDate(imp.firstEntryDate)} to {formatDate(imp.lastEntryDate)}
                  <span
                    className="inline-flex items-center rounded-full bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-700"
                    title="Every entry this import posted is read-only. Removing the import is the only way to take them out."
                  >
                    🔒 Locked
                  </span>
                </div>
                <div className="mt-0.5 text-sm text-slate-600">
                  {imp.sheetName} in {imp.fileName}, {imp.rowCount} rows, closing balance {formatCurrency(Math.abs(Number(imp.closingBalance)), 2)}{" "}
                  {Number(imp.closingBalance) < 0 ? "Cr" : "Dr"}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  {imp.lastInterestMonth
                    ? `Month-end interest is the ledger's own from ${formatAccrualMonth(nextMonth(imp.lastInterestMonth))}.`
                    : "The sheet has no interest entries."}{" "}
                  Posted {formatDate(imp.importedAt)}
                  {imp.importedByName ? ` by ${imp.importedByName}` : ""}.
                </div>
              </div>
              <div className="flex gap-2">
                {imp.hasFile && (
                  <Button variant="ghost" onClick={() => void download(imp.id)}>
                    Download original
                  </Button>
                )}
                <Button
                  variant="ghost"
                  className="text-dr"
                  disabled={remove.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Remove this history (${imp.rowCount} rows)? Every ledger entry it posted is taken out, and the loan's figures are recalculated.`,
                      )
                    ) {
                      remove.mutate(imp.id);
                    }
                  }}
                >
                  Remove
                </Button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <KpiLedgerSection loanId={loan.id} />
    </div>
  );
}

/** First of the month after a YYYY-MM-01 date. */
function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 12 ? `${y! + 1}-01-01` : `${y}-${String(m! + 1).padStart(2, "0")}-01`;
}

/** One borrower's history as it would post: its figures, anything stopping it, and every row. */
function PreviewPanel({ preview, title }: { preview: ImportPreview; title: string }) {
  const closing = preview.closingBalance;
  const blocked = preview.problems.length + preview.conflicts.length + preview.duplicates.length;

  return (
    <div className="flex flex-col gap-4">
      <h3 className="text-base font-semibold text-slate-900">{title}</h3>
      <MoneyStrip
        figures={[
          {
            label: "Period",
            value: <span className="text-lg">{preview.firstEntryDate ? `${formatDate(preview.firstEntryDate)} to ${formatDate(preview.lastEntryDate)}` : "—"}</span>,
          },
          { label: FIGURE.disbursed, value: formatCurrency(preview.totals.disbursed) },
          { label: FIGURE.received, value: formatCurrency(preview.totals.received) },
          { label: "Interest charged", value: formatCurrency(preview.totals.interest), note: `TDS ${formatCurrency(preview.totals.tds)}` },
          {
            label: "Closing balance",
            value: `${formatCurrency(Math.abs(closing))} ${closing < 0 ? "Cr" : "Dr"}`,
            note: closing === 0 ? "Paid off within the history" : undefined,
          },
        ]}
      />

      {blocked === 0 ? (
        <SuccessState message="Every row reads, and every balance matches the sheet. Its entries will be locked once posted." />
      ) : (
        <div className="rounded-lg border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-900">
          <p className="font-semibold">This history cannot be posted yet.</p>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {preview.problems.map((p) => (
              <li key={`p${p.index}`}>{p.index >= 0 ? `Row ${p.index + 1}: ${p.message}` : p.message}</li>
            ))}
            {preview.duplicates.map((d) => (
              <li key={d}>{d}</li>
            ))}
            {preview.conflicts.map((c) => (
              <li key={c}>The ledger already has {c.charAt(0).toLowerCase() + c.slice(1)} Remove it, or import a sheet that starts after it.</li>
            ))}
          </ul>
        </div>
      )}

      {/* About 8 rows tall; the rest scroll inside the box, under a header that stays put. */}
      <div className="max-h-[22rem] overflow-auto rounded-lg border border-slate-200 bg-white">
        <table className="min-w-full divide-y divide-slate-200 text-sm">
          <thead className="sticky top-0 z-10 bg-slate-50 shadow-[0_1px_0_0_var(--color-slate-200)]">
            <tr className="text-xs font-semibold text-slate-600">
              <th className="px-4 py-2.5 text-left">Date</th>
              <th className="px-4 py-2.5 text-left">Particulars</th>
              <th className="px-4 py-2.5 text-left">In the sheet</th>
              <th className="px-4 py-2.5 text-left">Becomes</th>
              <th className="px-4 py-2.5 text-right">Amount</th>
              <th className="px-4 py-2.5 text-right">Sheet balance</th>
              <th className="px-4 py-2.5 text-right">Ledger balance</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {preview.rows.map((r) => (
              <tr key={r.index} className={r.problem ? "bg-red-50" : undefined}>
                <td className="whitespace-nowrap px-4 py-2 text-slate-700">{r.entryDate ? formatDate(r.entryDate) : "—"}</td>
                <td className="max-w-sm px-4 py-2 text-slate-700">
                  {r.narration}
                  {r.problem && <div className="mt-0.5 text-xs font-medium text-red-700">{r.problem}</div>}
                </td>
                <td className="whitespace-nowrap px-4 py-2 text-slate-500">
                  {r.sourceVchType} {r.sourceVchNo}
                </td>
                <td
                  className={`whitespace-nowrap px-4 py-2 font-medium ${
                    r.kind ? KIND_CLASS[r.kind] : r.problem ? "text-red-700" : "text-slate-500"
                  }`}
                >
                  {r.kind ? KIND_LABEL[r.kind] : r.problem ? "Cannot post" : "Opening balance — matches"}
                </td>
                <td className="whitespace-nowrap px-4 py-2 text-right text-slate-900">{r.amount !== null ? formatCurrency(r.amount, 2) : "—"}</td>
                <td className="whitespace-nowrap px-4 py-2 text-right text-slate-700">
                  {r.sheetBalance !== null ? formatCurrency(r.sheetBalance, 2) : "—"}
                </td>
                <td className={`whitespace-nowrap px-4 py-2 text-right font-medium ${r.ties ? "text-slate-900" : "text-red-700"}`}>
                  {formatCurrency(r.computedBalance, 2)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
