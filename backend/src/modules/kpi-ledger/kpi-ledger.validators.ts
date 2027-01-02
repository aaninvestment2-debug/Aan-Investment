import { z } from "zod";

export const loanIdParamSchema = z.object({
  loanId: z.string().uuid(),
});

export const importIdParamSchema = z.object({
  loanId: z.string().uuid(),
  importId: z.string().uuid(),
});

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** page 1 = the first 30 rows in history order (rowIndex asc). */
export const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
});

/** One sheet row, every cell as the sheet shows it — no coercion here; sheet.ts reads them. */
const sheetRowSchema = z.object({
  date: z.string().nullable(),
  particulars: z.string().default(""),
  narration: z.string().nullish(),
  drCr: z.string().nullish(),
  vchType: z.string().nullable(),
  vchNo: z.string().nullable(),
  debit: z.string().nullable(),
  credit: z.string().nullable(),
  balance: z.string().nullable(),
  /** The sheet this row came from, when several sheets are posted together. */
  sheetName: z.string().max(255).nullish(),
});

/** One sheet of a workbook — or several, in date order — to preview or post into a loan's ledger. */
export const importSheetSchema = z.object({
  fileName: z.string().max(255).nullish(),
  sheetName: z.string().max(255).nullish(),
  meta: z.string().nullish(),
  /** Where the uploaded workbook is kept (POST /:loanId/workbook returned it). Checked against the loan in the service. */
  storagePath: z.string().max(500).nullish(),
  rows: z.array(sheetRowSchema).min(1, "The sheet has no rows.").max(20000, "The sheet has too many rows to import at once."),
  /**
   * Whose ledger this history goes into. Omitted = the loan's primary borrower
   * (an individual loan, or an approval requested before joint imports existed).
   */
  borrowerId: z.string().uuid().nullish(),
});

/**
 * One upload, posted as one unit: a history per borrower. On an individual
 * loan that is one; on a joint loan, one for each borrower whose sheets were
 * ticked — every borrower's own ledger. All post together or none do.
 */
export const importHistoriesSchema = z.object({
  histories: z
    .array(importSheetSchema)
    .min(1, "Tick at least one sheet.")
    .max(20, "Too many histories to post at once.")
    .refine(
      (hs) => new Set(hs.map((h) => h.borrowerId ?? "primary")).size === hs.length,
      "Two histories go to the same borrower. A borrower's sheets are posted together as one history.",
    ),
});
