import { apiRequest } from "../../lib/api";
import type {
  AddLoanBorrowerInput,
  LoanBorrower,
  RosterChangeResult,
  UpdateLoanBorrowerInput,
} from "./types";

interface Envelope<T> {
  success: true;
  data: T;
}

/** Who is on the loan, primary first. */
export async function listLoanBorrowers(loanId: string): Promise<LoanBorrower[]> {
  const res = await apiRequest<Envelope<LoanBorrower[]>>(`/api/v1/loans/${loanId}/borrowers`);
  return res.data;
}

/**
 * Adds a joint borrower, restating the other shares so the roster still totals
 * 100. A loan's primary borrower is fixed at creation, so there is no way to
 * add one here — the API refuses it.
 */
export async function addLoanBorrower(loanId: string, input: AddLoanBorrowerInput): Promise<RosterChangeResult> {
  const res = await apiRequest<Envelope<RosterChangeResult>>(`/api/v1/loans/${loanId}/borrowers`, {
    method: "POST",
    body: JSON.stringify({ ...input, role: "JOINT" }),
  });
  return res.data;
}

/** Changes one association: its share, whether it is active, or its note. */
export async function updateLoanBorrower(
  loanId: string,
  borrowerId: string,
  input: UpdateLoanBorrowerInput,
): Promise<RosterChangeResult> {
  const res = await apiRequest<Envelope<RosterChangeResult>>(`/api/v1/loans/${loanId}/borrowers/${borrowerId}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return res.data;
}

/**
 * Takes a borrower off the loan and gives their share back to the others, pro
 * rata. Only ever allowed for a borrower with no ledger entries — one that has
 * posted anything is deactivated instead, so their history stays readable.
 */
export async function removeLoanBorrower(loanId: string, borrowerId: string): Promise<RosterChangeResult> {
  const res = await apiRequest<Envelope<RosterChangeResult>>(`/api/v1/loans/${loanId}/borrowers/${borrowerId}`, {
    method: "DELETE",
  });
  return res.data;
}
