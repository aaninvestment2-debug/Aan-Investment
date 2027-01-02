import { Router } from "express";
import { validate } from "../../middleware/validate";
import { authenticate } from "../auth/auth.middleware";
import { authorize } from "../auth/authorize.middleware";
import {
  loanIdParamSchema,
  createEntrySchema,
  createTransactionSchema,
  entryIdParamSchema,
  ledgerScopeQuerySchema,
  splitSchema,
  updateEntrySchema,
} from "./ledger.validators";
import * as controller from "./ledger.controller";

/**
 * ledgerRouter — mounted at /ledger. Every route is scoped to one LOAN account.
 *  GET    /:loanId                     full ledger + computed running balances (self-heals missing month-end journals)
 *  POST   /:loanId/entries             record a manual Payment or Receipt, against one borrower
 *  POST   /:loanId/transactions        record a loan-level event, split across the loan's borrowers
 *  PATCH  /:loanId/entries/:entryId    edit a hand-recorded Payment or Receipt
 *  DELETE /:loanId/entries/:entryId    remove a hand-recorded Payment or Receipt
 *  GET    /:loanId/settings            the interest configuration this ledger is accruing at — read-only
 *  GET    /:loanId/dpd                 month-by-month DPD history — read-only
 *  GET    /:loanId/schedules           what each borrower owes month by month — read-only
 *
 * The ledger and DPD reads take an optional `?borrowerId=`: with it, that
 * borrower's own ledger or DPD; without it, the loan's consolidated view. They
 * read the same rows either way — a borrower's ledger is a filter over the
 * loan's, never a second copy of it — so the two cannot disagree and no entry
 * is counted twice.
 *
 * The two editing routes change a loan's money, so they carry the same
 * `loan:update` grant the Loan module's own edit route does. They reach only a
 * MANUAL Payment/Receipt: an IMPORTED entry is locked and a SYSTEM month-end
 * journal is the ledger's own, and both are refused in the service, not merely
 * hidden in the UI. See modules/ledger/entryRules.ts.
 *
 * There is deliberately no rate-writing route here. The Loan module is the
 * source of the current interest configuration; the ledger reads it and
 * snapshots what each posted month accrued under. Editing a rate from this
 * side would either fork a second source of truth or rewrite history.
 */
export const ledgerRouter = Router();

// Approving left-over money is open to every signed-in user.
// "/pending-splits" comes before "/:loanId" so it is not read as a loan id.
ledgerRouter.get("/pending-splits", authenticate, controller.getPendingSplits);

ledgerRouter.post(
  "/:loanId/entries/:entryId/split",
  authenticate,
  validate({ params: entryIdParamSchema, body: splitSchema }),
  controller.approveSplit
);

ledgerRouter.get(
  "/:loanId",
  authenticate,
  validate({ params: loanIdParamSchema, query: ledgerScopeQuerySchema }),
  controller.getLedger
);

ledgerRouter.get(
  "/:loanId/schedules",
  authenticate,
  validate({ params: loanIdParamSchema }),
  controller.getSchedules
);

ledgerRouter.post(
  "/:loanId/transactions",
  authenticate,
  validate({ params: loanIdParamSchema, body: createTransactionSchema }),
  controller.createTransaction
);

ledgerRouter.post(
  "/:loanId/entries",
  authenticate,
  validate({ params: loanIdParamSchema, body: createEntrySchema }),
  controller.createEntry
);

ledgerRouter.patch(
  "/:loanId/entries/:entryId",
  authenticate,
  authorize("loan:update"),
  validate({ params: entryIdParamSchema, body: updateEntrySchema }),
  controller.updateEntry
);

ledgerRouter.delete(
  "/:loanId/entries/:entryId",
  authenticate,
  authorize("loan:update"),
  validate({ params: entryIdParamSchema }),
  controller.deleteEntry
);

ledgerRouter.get(
  "/:loanId/settings",
  authenticate,
  validate({ params: loanIdParamSchema }),
  controller.getLedgerSettings
);

ledgerRouter.get(
  "/:loanId/dpd",
  authenticate,
  validate({ params: loanIdParamSchema, query: ledgerScopeQuerySchema }),
  controller.getDpdHistory
);
