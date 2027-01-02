/** The database reads the independent calculation needs. SELECTs only — it writes nothing. */

import { and, eq, isNull } from "drizzle-orm";

import { BadRequestError, NotFoundError } from "../../common/errors";
import { db, interestConfigs, loans } from "../../db";
import { getEntriesForLoan } from "../ledger/ledger.repository";
import * as loanBorrowerRepository from "../loan-borrower/loan-borrower.repository";
import { computeStatement, effectiveRates, type Frequency, type Method } from "./statement";

export interface StatementQuery {
  borrowerId?: string;
  asOf?: string;
  frequency: Frequency;
  method: Method;
  principalParts: Map<string, number>;
}

/** Today in India, whatever timezone the server runs in. */
const todayInIndia = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

export async function getStatement(loanId: string, query: StatementQuery) {
  const [loan] = await db
    .select({ loanAccountNumber: loans.loanAccountNumber, maturityDate: loans.maturityDate })
    .from(loans)
    .where(and(eq(loans.id, loanId), isNull(loans.deletedAt)))
    .limit(1);
  if (!loan) throw new NotFoundError("Loan not found.");

  const roster = await loanBorrowerRepository.findByLoan(loanId);
  // Interest is per borrower on a joint loan; with none named, the primary one.
  const borrower = query.borrowerId ? roster.find((b) => b.borrowerId === query.borrowerId) : roster[0];
  if (query.borrowerId && !borrower) throw new NotFoundError("That borrower is not on this loan.");

  const rates = await db.select().from(interestConfigs).where(eq(interestConfigs.loanId, loanId));
  const header = {
    loanAccountNumber: loan.loanAccountNumber,
    maturityDate: loan.maturityDate,
    borrowerId: borrower?.borrowerId ?? null,
    borrowerName: borrower?.borrowerName ?? null,
    borrowers: roster.map((b) => ({ id: b.borrowerId, name: b.borrowerName })),
  };

  // Not calculated until the stored rate's meaning is confirmed (docs/audit-fixed-monthly.sql).
  const blocked =
    rates.length === 0
      ? "This loan has no interest configuration."
      : effectiveRates(rates).some((r) => r.interestBasis === "FIXED_MONTHLY")
        ? "This loan uses Fixed Monthly Interest, which reads the stored rate as a monthly rate. " +
          "Confirm the rate before relying on any calculation."
        : null;
  if (blocked) return { ...header, blocked, statement: null };

  const entries = await getEntriesForLoan(loanId, borrower?.borrowerId);

  for (const [id, part] of query.principalParts) {
    const receipt = entries.find((e) => e.id === id && e.vchType === "RECEIPT");
    if (!receipt || part > Number(receipt.credit)) {
      throw new BadRequestError("A principal repayment cannot exceed the receipt it comes from.");
    }
  }

  return {
    ...header,
    blocked: null,
    statement: computeStatement({
      entries,
      rates,
      asOf: query.asOf ?? todayInIndia(),
      frequency: query.frequency,
      method: query.method,
      principalParts: query.principalParts,
    }),
  };
}
