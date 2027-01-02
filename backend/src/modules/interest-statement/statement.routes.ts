/**
 * Mounted at /interest-statement. One GET, and no route that writes.
 *  GET /:loanId?borrowerId&asOf&frequency&method&principal=<receiptId>:<amount>,…
 */

import { Router } from "express";
import { z } from "zod";

import { validate } from "../../middleware/validate";
import { authenticate } from "../auth/auth.middleware";
import { getStatement, type StatementQuery } from "./statement.service";

const principalParts = z
  .string()
  .regex(/^([0-9a-f-]{36}:\d+(\.\d{1,2})?)(,[0-9a-f-]{36}:\d+(\.\d{1,2})?)*$/i)
  .optional()
  .transform((v) => new Map((v ? v.split(",") : []).map((p) => [p.slice(0, 36), Number(p.slice(37))])));

export const querySchema = z.object({
  borrowerId: z.string().uuid().optional(),
  // Every day up to this date is walked, so a far-off year would stall the server.
  asOf: z.string().date().refine((d) => d <= "2100-12-31", "Choose a date up to 2100.").optional(),
  frequency: z.enum(["MONTHLY", "QUARTERLY"]).default("QUARTERLY"),
  method: z.enum(["LOAN_BASIS", "CALENDAR_MONTH", "ACTUAL_365", "ACTUAL_360", "MONTHLY_30"]).default("LOAN_BASIS"),
  principal: principalParts,
});

export const interestStatementRouter = Router();

interestStatementRouter.get(
  "/:loanId",
  authenticate,
  validate({ params: z.object({ loanId: z.string().uuid() }), query: querySchema }),
  async (req, res, next) => {
    try {
      const { loanId } = req.valid!.params as { loanId: string };
      const { principal, ...rest } = req.valid!.query as z.infer<typeof querySchema>;
      const data = await getStatement(loanId, { ...rest, principalParts: principal } satisfies StatementQuery);
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  },
);
