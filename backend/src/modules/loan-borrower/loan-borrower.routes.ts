import { Router } from "express";

import { asyncHandler } from "../../common/http/asyncHandler";
import { validate } from "../../common/middleware/validate";
import { authenticate } from "../auth/auth.middleware";
import { authorize } from "../auth/authorize.middleware";
import * as controller from "./loan-borrower.controller";
import {
    addLoanBorrowerSchema,
    loanBorrowerParamSchema,
    loanIdParamSchema,
    updateLoanBorrowerSchema,
} from "./loan-borrower.validators";

/**
 * Mounted under /loans/:loanId/borrowers — a loan's borrower roster.
 *
 *   GET    /                 who is on the loan, primary first
 *   POST   /                 add a joint borrower, restating the other shares
 *   PATCH  /:borrowerId      change a share, deactivate, or annotate
 *   DELETE /:borrowerId      take off a borrower that has posted nothing
 *
 * The three writing routes carry the same `loan:update` grant the Loan
 * module's own edit route does: who carries a loan, and for how much, decides
 * where future money lands, so it is a loan edit in every sense that matters.
 * An employee's change is held for approval in the service, not refused here.
 */
export const loanBorrowerRouter = Router({ mergeParams: true });

loanBorrowerRouter.get(
    "/",
    authenticate,
    validate({ params: loanIdParamSchema }),
    asyncHandler(controller.listBorrowers),
);

loanBorrowerRouter.post(
    "/",
    authenticate,
    authorize("loan:update"),
    validate({ params: loanIdParamSchema, body: addLoanBorrowerSchema }),
    asyncHandler(controller.addBorrower),
);

loanBorrowerRouter.patch(
    "/:borrowerId",
    authenticate,
    authorize("loan:update"),
    validate({ params: loanBorrowerParamSchema, body: updateLoanBorrowerSchema }),
    asyncHandler(controller.updateBorrower),
);

loanBorrowerRouter.delete(
    "/:borrowerId",
    authenticate,
    authorize("loan:update"),
    validate({ params: loanBorrowerParamSchema }),
    asyncHandler(controller.removeBorrower),
);

export default loanBorrowerRouter;
