import { z } from "zod";

/**
 * The borrower roster a loan is created or edited with.
 *
 * Every rule the brief states about allocation is checked here, before any
 * service or database sees the request, so a bad roster is a 422 with a field
 * error rather than a constraint violation surfacing from Postgres:
 *
 *   - exactly one PRIMARY;
 *   - no borrower twice;
 *   - shares totalling exactly 100%, neither short nor over.
 *
 * The total is compared in basis points rather than as floats: 33.3333 three
 * times is 99.9999, which is not 100 and must be refused, while 0.1 + 0.2 must
 * not be allowed to fail on a representation artefact.
 */

const uuid = z.string().uuid("must be a valid UUID");

/** Percentage of a loan, 0–100, at most 4 decimal places — the column's own scale. */
const sharePercent = z.coerce
    .number({ error: "must be a number" })
    .finite("must be a finite number")
    .min(0, "must be zero or positive")
    .max(100, "cannot exceed 100%")
    .refine(
        (n) => Math.abs(n * 10_000 - Math.round(n * 10_000)) < 1e-6,
        "must have at most 4 decimal places",
    );

export const loanBorrowerEntrySchema = z
    .object({
        borrowerId: uuid,
        role: z.enum(["PRIMARY", "JOINT"]),
        sharePercent,
        notes: z.string().trim().max(2000).optional(),
    })
    .strict();

/** Shares are summed as whole basis points, so the comparison is exact. */
const basisPoints = (percent: number): number => Math.round(percent * 10_000);

const TOTAL_BASIS_POINTS = 1_000_000;

/**
 * A complete roster: what the loan's borrowers are, in full. Used on create,
 * and on any edit that restates the whole set.
 */
export const loanBorrowerRosterSchema = z
    .array(loanBorrowerEntrySchema)
    .min(1, "a loan must have at least one borrower")
    .superRefine((rows, ctx) => {
        const primaries = rows.filter((r) => r.role === "PRIMARY");
        if (primaries.length === 0) {
            ctx.addIssue({ code: "custom", message: "one borrower must be the primary borrower" });
        }
        if (primaries.length > 1) {
            ctx.addIssue({ code: "custom", message: "only one borrower can be the primary borrower" });
        }

        const seen = new Set<string>();
        rows.forEach((row, index) => {
            if (seen.has(row.borrowerId)) {
                ctx.addIssue({
                    code: "custom",
                    path: [index, "borrowerId"],
                    message: "this borrower is already on the loan",
                });
            }
            seen.add(row.borrowerId);
        });

        const total = rows.reduce((sum, r) => sum + basisPoints(r.sharePercent), 0);
        if (total !== TOTAL_BASIS_POINTS) {
            const asPercent = (total / 10_000).toFixed(4).replace(/\.?0+$/, "");
            ctx.addIssue({
                code: "custom",
                message:
                    total < TOTAL_BASIS_POINTS
                        ? `allocation totals ${asPercent}%, which is incomplete — it must total exactly 100%`
                        : `allocation totals ${asPercent}%, which exceeds 100% — it must total exactly 100%`,
            });
        }
    });

/** Adding one borrower to a loan that already has a roster, restating the shares with them in it. */
export const addLoanBorrowerSchema = z
    .object({
        borrowerId: uuid,
        role: z.enum(["PRIMARY", "JOINT"]).default("JOINT"),
        sharePercent,
        notes: z.string().trim().max(2000).optional(),
        /**
         * The shares every other borrower on the loan moves to, so the roster
         * still totals 100 once this one joins. Keyed by borrower id.
         */
        rebalance: z.record(uuid, sharePercent).optional(),
    })
    .strict();

/** Changing one association: its share, its notes, or whether it is active. */
export const updateLoanBorrowerSchema = z
    .object({
        sharePercent: sharePercent.optional(),
        status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
        notes: z.string().trim().max(2000).nullable().optional(),
        rebalance: z.record(uuid, sharePercent).optional(),
    })
    .strict()
    .refine(
        (v) => v.sharePercent !== undefined || v.status !== undefined || v.notes !== undefined,
        "nothing to change",
    );

export const loanIdParamSchema = z.object({ loanId: uuid }).strict();

export const loanBorrowerParamSchema = z
    .object({ loanId: uuid, borrowerId: uuid })
    .strict();
