/**
 * Approving the money a Receipt (or a TDS credit) left over after the
 * interest then due: principal repayment, advance interest, or a split of the
 * two. Nothing about it reaches principal until somebody says so here, and no
 * ledger entry is written to — see receipt_splits.
 */

import { BadRequestError, NotFoundError } from "../../common/errors";
import { AUDIT_ENTITY } from "../audit/audit.constants";
import { recordAudit } from "../audit/audit.service";
import type { RequestActor } from "../../common/http/actor";
import { allocateLedger } from "./allocation";
import {
  getEntriesForLoan,
  getEntriesForLoans,
  getLoansWithCredits,
  inLedgerTransaction,
  saveReceiptSplit,
  type LedgerEntryRow,
} from "./ledger.repository";
import { recomputeMonthsFrom } from "./ledger.service";
import { syncLoanStatusWithLedger } from "./loanStatus";
import { todayIso } from "./snapshot.service";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface SaveSplitInput {
  loanId: string;
  entryId: string;
  principalAmount: number;
  advanceAmount: number;
}

export async function saveSplit(input: SaveSplitInput, actor: RequestActor): Promise<void> {
  const entries = await getEntriesForLoan(input.loanId);
  const entry = entries.find((e) => e.id === input.entryId);
  if (!entry) {
    throw new NotFoundError(`Ledger entry ${input.entryId} was not found on loan ${input.loanId}.`);
  }
  if (entry.entryDate > todayIso()) {
    throw new BadRequestError("This entry is dated after today. It can be approved once its date arrives.");
  }

  const allocation = allocateLedger(entries).receipts.get(entry.id);
  const surplus = round2((allocation?.principal ?? 0) + (allocation?.advance ?? 0));
  if (surplus <= 0) {
    throw new BadRequestError("This entry only paid interest that was due, so there is nothing to approve.");
  }
  if (round2(input.principalAmount + input.advanceAmount) !== surplus) {
    throw new BadRequestError(
      `Principal repayment and advance interest must add up to ${surplus.toFixed(2)}.`,
      { field: "principalAmount" },
    );
  }

  await inLedgerTransaction(async (tx) => {
    await saveReceiptSplit({ ...input, decidedBy: actor.userId }, tx);
    await recordAudit(
      {
        actor: { userId: actor.userId, ipAddress: actor.ipAddress, userAgent: actor.userAgent },
        action: "UPDATE",
        entityType: AUDIT_ENTITY.LEDGER_ENTRY,
        entityId: entry.id,
        oldValues: { loanId: input.loanId, vchNo: entry.vchNo, approvedSplit: entry.split ?? null },
        newValues: { principalAmount: input.principalAmount, advanceAmount: input.advanceAmount },
      },
      tx,
    );
  });

  // The choice moves the balance interest runs on, from this entry's month on.
  const [y, m, d] = entry.entryDate.split("-").map(Number);
  await recomputeMonthsFrom(input.loanId, new Date(y!, m! - 1, d!));
  await syncLoanStatusWithLedger(input.loanId);
}

export interface PendingSplit {
  loanId: string;
  loanAccountNumber: string;
  borrowerName: string;
  entryId: string;
  vchNo: string;
  entryDate: string;
  /** The money left over, waiting to be approved. */
  amount: number;
}

/** Every entry, across all loans, whose left-over money nobody has approved yet — imported history included. */
export async function listPendingSplits(): Promise<PendingSplit[]> {
  const credited = await getLoansWithCredits();
  const numbers = new Map(credited.map((c) => [c.loanId, c.loanAccountNumber]));
  const names = new Map(credited.map((c) => [c.borrowerId, c.borrowerName]));
  const byLoan = new Map<string, LedgerEntryRow[]>(credited.map((c) => [c.loanId, []]));
  for (const row of await getEntriesForLoans([...byLoan.keys()])) byLoan.get(row.loanId)!.push(row);

  const today = todayIso();
  const pending: PendingSplit[] = [];
  for (const [loanId, entries] of byLoan) {
    const { receipts } = allocateLedger(entries);
    for (const e of entries) {
      const allocation = receipts.get(e.id);
      if (allocation?.approval !== "PENDING" || e.entryDate > today) continue;
      pending.push({
        loanId,
        loanAccountNumber: numbers.get(loanId)!,
        borrowerName: names.get(e.borrowerId) ?? "",
        entryId: e.id,
        vchNo: e.vchNo,
        entryDate: e.entryDate,
        amount: allocation.advance,
      });
    }
  }
  return pending;
}
