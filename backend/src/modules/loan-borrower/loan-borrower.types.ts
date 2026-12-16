import type { z } from "zod";

import type { loanBorrowers } from "../../db/schema";
import type {
    addLoanBorrowerSchema,
    loanBorrowerRosterSchema,
    updateLoanBorrowerSchema,
} from "./loan-borrower.validators";

/** Row as stored/returned by the database. */
export type LoanBorrower = typeof loanBorrowers.$inferSelect;

/** Shape accepted by Drizzle's insert. */
export type NewLoanBorrower = typeof loanBorrowers.$inferInsert;

/** Validated (coerced) API inputs. */
export type LoanBorrowerRosterInput = z.infer<typeof loanBorrowerRosterSchema>;
export type AddLoanBorrowerInput = z.infer<typeof addLoanBorrowerSchema>;
export type UpdateLoanBorrowerInput = z.infer<typeof updateLoanBorrowerSchema>;

/**
 * A roster row as every read returns it: the association, the borrower's own
 * display fields, and the principal their share comes to on this loan.
 *
 * `allocatedPrincipal` is the sanctioned amount at this share — what the
 * borrower is down for. It is NOT their outstanding balance, which is read off
 * their own ledger entries and can differ the moment anything is disbursed or
 * received.
 */
export interface LoanBorrowerWithDetail {
    id: string;
    loanId: string;
    borrowerId: string;
    role: "PRIMARY" | "JOINT";
    sharePercent: string;
    status: "ACTIVE" | "INACTIVE";
    notes: string | null;
    borrowerName: string;
    borrowerCode: string;
    borrowerType: string;
    phone: string | null;
    email: string | null;
    /** Sanctioned amount × share. */
    allocatedPrincipal: number;
}

/** A loan a borrower is party to — the Borrower page's own read, the mirror of the above. */
export interface BorrowerLoanParticipation {
    loanId: string;
    loanAccountNumber: string;
    loanStatus: string | null;
    role: "PRIMARY" | "JOINT";
    sharePercent: string;
    status: "ACTIVE" | "INACTIVE";
    sanctionedAmount: string;
    allocatedPrincipal: number;
}
