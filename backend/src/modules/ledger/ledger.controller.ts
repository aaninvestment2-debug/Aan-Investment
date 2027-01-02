import type { RequestHandler } from "express";
import { actorFrom } from "../../common/http/actor";
import {
  getLoanLedger,
  getLoanSchedules,
  getSettings,
  requestDeleteLedgerEntry,
  requestRecordLoanTransaction,
  requestRecordPaymentOrReceipt,
  requestUpdateLedgerEntry,
} from "./ledger.service";
import { getDpdGrid } from "./dpd.service";
import { listPendingSplits, saveSplit } from "./split.service";
import { notifyPaymentReceipt } from "../notifications/services/event-notifications";
import type { EntryPatch } from "./entryRules";

/**
 * GET /:loanId — the loan's ledger. `?borrowerId=` narrows it to that
 * borrower's own entries; without it the response is the consolidated ledger.
 * Both are the same rows, so the one can never disagree with the other.
 */
export const getLedger: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const { borrowerId } = (req.valid!.query ?? {}) as { borrowerId?: string };
    const ledger = await getLoanLedger(loanId, borrowerId);
    res.json({ success: true, data: ledger });
  } catch (err) {
    next(err);
  }
};

/** GET /:loanId/schedules — what each borrower owes month by month, and the loan as a whole. */
export const getSchedules: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    res.json({ success: true, data: await getLoanSchedules(loanId) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /:loanId/transactions — one money event, split across the loan's
 * borrowers. On a loan with a single borrower this is the same thing as one
 * entry; on a joint loan it is the only way to record a disbursement that
 * belongs to the loan rather than to one of its borrowers.
 */
export const createTransaction: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const body = req.valid!.body as {
      txnDate: string;
      txnType: "PAYMENT" | "RECEIPT";
      totalAmount: number;
      narration?: string;
      splits?: { borrowerId: string; amount: number }[];
    };
    const result = await requestRecordLoanTransaction({ loanId, ...body }, actorFrom(req));
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const createEntry: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const body = req.valid!.body as {
      entryDate: string;
      vchType: "PAYMENT" | "RECEIPT";
      amount: number;
      narration?: string;
      borrowerId?: string;
    };
    const result = await requestRecordPaymentOrReceipt({ loanId, ...body }, actorFrom(req));

    // Only fire the borrower notification once the entry has actually been
    // posted — an employee's request pending approval has not moved any
    // money yet.
    if (result.entry && body.vchType === "RECEIPT") {
      notifyPaymentReceipt({
        loanId,
        amount: body.amount,
        paymentDate: body.entryDate,
        receiptNumber: result.entry.id.slice(0, 8).toUpperCase(),
      }).catch(() => {});
    }

    res.status(201).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const getPendingSplits: RequestHandler = async (_req, res, next) => {
  try {
    res.json({ success: true, data: await listPendingSplits() });
  } catch (err) {
    next(err);
  }
};

export const approveSplit: RequestHandler = async (req, res, next) => {
  try {
    const { loanId, entryId } = req.valid!.params as { loanId: string; entryId: string };
    const body = req.valid!.body as { principalAmount: number; advanceAmount: number };
    await saveSplit({ loanId, entryId, ...body }, actorFrom(req));
    res.json({ success: true, data: null });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /:loanId/entries/:entryId — edit a hand-recorded Payment or Receipt.
 * A locked (imported) or system-posted entry is refused by the service, which
 * writes nothing on the way to that refusal.
 */
export const updateEntry: RequestHandler = async (req, res, next) => {
  try {
    const { loanId, entryId } = req.valid!.params as { loanId: string; entryId: string };
    const result = await requestUpdateLedgerEntry(loanId, entryId, req.valid!.body as EntryPatch, actorFrom(req));
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

/** DELETE /:loanId/entries/:entryId — remove a hand-recorded Payment or Receipt. */
export const deleteEntry: RequestHandler = async (req, res, next) => {
  try {
    const { loanId, entryId } = req.valid!.params as { loanId: string; entryId: string };
    const result = await requestDeleteLedgerEntry(loanId, entryId, actorFrom(req));
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

export const getLedgerSettings: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const settings = await getSettings(loanId);
    res.json({ success: true, data: settings });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /:loanId/dpd — the DPD grid. `?borrowerId=` measures that borrower's own
 * obligations against their own receipts; without it, the loan as a whole.
 * One borrower being current says nothing about another, which is the point.
 */
export const getDpdHistory: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const { borrowerId } = (req.valid!.query ?? {}) as { borrowerId?: string };
    const grid = await getDpdGrid(loanId, borrowerId);
    res.json({ success: true, data: grid });
  } catch (err) {
    next(err);
  }
};
