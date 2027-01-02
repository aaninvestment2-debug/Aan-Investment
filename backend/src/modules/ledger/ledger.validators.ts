import { z } from "zod";

import { EDITABLE_VCH_TYPES } from "./entryRules";

export const loanIdParamSchema = z.object({
  loanId: z.string().uuid(),
});

/**
 * Which ledger to read: one borrower's, or — with no `borrowerId` — the
 * consolidated one. The same rows either way; see ledger.repository.ts.
 */
export const ledgerScopeQuerySchema = z.object({
  borrowerId: z.string().uuid().optional(),
});

export const borrowerIdParamSchema = z.object({
  loanId: z.string().uuid(),
  borrowerId: z.string().uuid(),
});

export const entryIdParamSchema = z.object({
  loanId: z.string().uuid(),
  entryId: z.string().uuid(),
});

export const createEntrySchema = z.object({
  entryDate: z.string().date(),
  vchType: z.enum(["PAYMENT", "RECEIPT"]),
  amount: z.coerce.number().positive(),
  narration: z.string().optional(),
  /**
   * Whose entry this is. A receipt belongs to the borrower who actually paid,
   * so it is named here; a loan with one borrower may omit it, since there is
   * only one possible answer.
   */
  borrowerId: z.string().uuid().optional(),
});

/** What is approved for one entry's left-over money. The two must add up to it. */
export const splitSchema = z.object({
  principalAmount: z.coerce.number().nonnegative(),
  advanceAmount: z.coerce.number().nonnegative(),
});

/**
 * A loan-level money event, split across the loan's borrowers.
 *
 * `splits` given: used verbatim, and must add up to `totalAmount` to the
 * paisa. Omitted: the roster's own shares decide, which is what "configurable
 * allocation instead of an equal split" means in practice — the shares are the
 * configuration, and this is where they are applied.
 */
export const createTransactionSchema = z
  .object({
    txnDate: z.string().date(),
    txnType: z.enum(["PAYMENT", "RECEIPT"]),
    totalAmount: z.coerce.number().positive(),
    narration: z.string().optional(),
    splits: z
      .array(
        z
          .object({
            borrowerId: z.string().uuid(),
            amount: z.coerce.number().nonnegative(),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.splits) return;

    const seen = new Set<string>();
    data.splits.forEach((split, index) => {
      if (seen.has(split.borrowerId)) {
        ctx.addIssue({
          code: "custom",
          path: ["splits", index, "borrowerId"],
          message: "this borrower appears twice in the split",
        });
      }
      seen.add(split.borrowerId);
    });

    // Compared in paise: 0.1 + 0.2 must not fail on a float artefact, and a
    // split that is genuinely a paisa out must not pass.
    const partsPaise = data.splits.reduce((sum, s) => sum + Math.round(s.amount * 100), 0);
    const totalPaise = Math.round(data.totalAmount * 100);
    if (partsPaise !== totalPaise) {
      ctx.addIssue({
        code: "custom",
        path: ["splits"],
        message: `the split comes to ${(partsPaise / 100).toFixed(2)} but the transaction is for ${(totalPaise / 100).toFixed(2)}; they must be equal`,
      });
    }
  });

/**
 * An edit to a hand-recorded Payment/Receipt. Every field is optional — the
 * ones sent are the ones that change — but a request that sends none is
 * refused rather than silently doing nothing.
 *
 * This is also the list of what may be edited at all. A derived or
 * system-managed column (debit/credit, vchNo, the rate/basis snapshots, the
 * accrual month, source, importId…) has no key here, so a request naming one
 * cannot reach the row: Zod strips it. See entryRules.ts.
 */
export const updateEntrySchema = z
  .object({
    entryDate: z.string().date().optional(),
    vchType: z.enum(EDITABLE_VCH_TYPES).optional(),
    amount: z.coerce.number().positive().optional(),
    /** Empty or null clears the narration. */
    narration: z.string().nullish(),
  })
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Send at least one field to change: entryDate, vchType, amount or narration.",
  });
