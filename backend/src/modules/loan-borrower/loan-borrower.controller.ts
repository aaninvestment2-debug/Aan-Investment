import type { Request, Response } from "express";

import { sendCreated, sendSuccess } from "../../common/http/apiResponse";
import { actorFrom } from "../../common/http/actor";
import { getValidated } from "../../common/middleware/validate";
import * as service from "./loan-borrower.service";
import type {
    addLoanBorrowerSchema,
    loanBorrowerParamSchema,
    loanIdParamSchema,
    updateLoanBorrowerSchema,
} from "./loan-borrower.validators";

/**
 * Loan-borrower roster HTTP controllers. Thin by the module convention: read
 * validated input, delegate, shape the response. Every write answers with the
 * roster as it now stands plus any pending change request, so the caller never
 * has to guess whether its change applied or is waiting for approval.
 */

export const listBorrowers = async (_req: Request, res: Response): Promise<void> => {
    const { loanId } = getValidated<typeof loanIdParamSchema>(res, "params");
    sendSuccess(res, await service.getRoster(loanId));
};

export const addBorrower = async (req: Request, res: Response): Promise<void> => {
    const { loanId } = getValidated<typeof loanIdParamSchema>(res, "params");
    const input = getValidated<typeof addLoanBorrowerSchema>(res, "body");
    const result = await service.requestAddBorrower(loanId, input, actorFrom(req));
    sendCreated(res, result);
};

export const updateBorrower = async (req: Request, res: Response): Promise<void> => {
    const { loanId, borrowerId } = getValidated<typeof loanBorrowerParamSchema>(res, "params");
    const input = getValidated<typeof updateLoanBorrowerSchema>(res, "body");
    const result = await service.requestUpdateBorrower(loanId, borrowerId, input, actorFrom(req));
    sendSuccess(res, result);
};

export const removeBorrower = async (req: Request, res: Response): Promise<void> => {
    const { loanId, borrowerId } = getValidated<typeof loanBorrowerParamSchema>(res, "params");
    const result = await service.requestRemoveBorrower(loanId, borrowerId, actorFrom(req));
    sendSuccess(res, result);
};
