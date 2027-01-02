import { apiRequest, toQueryString } from "../../lib/api";
import type {
  CreateEntryInput,
  CreateTransactionInput,
  DpdGrid,
  LedgerWriteResult,
  LoanLedger,
  LoanSchedules,
  PendingSplit,
  RecordTransactionResult,
  UpdateEntryInput,
} from "./types";

interface Envelope<T> {
  success: true;
  data: T;
}

/**
 * The loan's ledger. With `borrowerId`, that borrower's own ledger; without
 * it, the loan's consolidated ledger. Both read the same rows — one is a
 * filter over the other, never a second copy — so they cannot disagree.
 */
export async function getLedger(loanId: string, borrowerId?: string | null): Promise<LoanLedger> {
  const res = await apiRequest<Envelope<LoanLedger>>(
    `/ledger/${loanId}${toQueryString({ borrowerId: borrowerId ?? undefined })}`,
  );
  return res.data;
}

/**
 * Records one money event and splits it across the loan's borrowers: the
 * shares decide the split unless `splits` names the amounts. Either way the
 * parts must come to the total exactly, and the whole thing is written in one
 * transaction — there is no state in which a loan has been part-disbursed.
 */
export async function createTransaction(
  loanId: string,
  input: CreateTransactionInput,
): Promise<RecordTransactionResult> {
  const res = await apiRequest<Envelope<RecordTransactionResult>>(`/ledger/${loanId}/transactions`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

/** What each borrower owes month by month, and the loan as a whole. */
export async function getSchedules(loanId: string): Promise<LoanSchedules> {
  const res = await apiRequest<Envelope<LoanSchedules>>(`/ledger/${loanId}/schedules`);
  return res.data;
}

export async function createEntry(loanId: string, input: CreateEntryInput): Promise<LedgerWriteResult> {
  const res = await apiRequest<Envelope<LedgerWriteResult>>(`/ledger/${loanId}/entries`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return res.data;
}

/**
 * Edit a hand-recorded Payment or Receipt. The server refuses a locked
 * (imported) or system-posted entry with 403 and the reason, whatever the UI
 * offered.
 */
export async function updateEntry(loanId: string, entryId: string, input: UpdateEntryInput): Promise<LedgerWriteResult> {
  const res = await apiRequest<Envelope<LedgerWriteResult>>(`/ledger/${loanId}/entries/${entryId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return res.data;
}

/** Remove a hand-recorded Payment or Receipt. Locked entries go only with their whole import. */
export async function deleteEntry(loanId: string, entryId: string): Promise<LedgerWriteResult> {
  const res = await apiRequest<Envelope<LedgerWriteResult>>(`/ledger/${loanId}/entries/${entryId}`, {
    method: "DELETE",
  });
  return res.data;
}

export async function approveSplit(
  loanId: string,
  entryId: string,
  input: { principalAmount: number; advanceAmount: number },
): Promise<void> {
  await apiRequest(`/ledger/${loanId}/entries/${entryId}/split`, { method: "POST", body: JSON.stringify(input) });
}

export async function getPendingSplits(): Promise<PendingSplit[]> {
  const res = await apiRequest<Envelope<PendingSplit[]>>("/ledger/pending-splits");
  return res.data;
}

/** Month-by-month DPD: one borrower's, or the loan's consolidated, as `borrowerId` says. */
export async function getDpdHistory(loanId: string, borrowerId?: string | null): Promise<DpdGrid> {
  const res = await apiRequest<Envelope<DpdGrid>>(
    `/ledger/${loanId}/dpd${toQueryString({ borrowerId: borrowerId ?? undefined })}`,
  );
  return res.data;
}
