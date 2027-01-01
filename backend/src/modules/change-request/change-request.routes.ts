import { Router } from "express";
import { validate } from "../../middleware/validate";
import { authenticate } from "../auth/auth.middleware";
import {
    allFiltersBodySchema,
    bulkIdsBodySchema,
    changeRequestIdParamSchema,
    listChangeRequestsQuerySchema,
    reviewBodySchema,
} from "./change-request.validators";
import * as controller from "./change-request.controller";

/**
 * changeRequestRouter — mounted at /change-requests.
 *  GET  /                      any authenticated user — pending requests; non-admins see ledger ones only
 *  GET  /mine                  any authenticated user — their own requests
 *  GET  /pending-loan-ids       any authenticated user — loan ids with something pending (badge)
 *  POST /:id/approve
 *  POST /:id/reject
 *  POST /bulk-approve          body { ids, notes? }
 *  POST /bulk-reject           body { ids, notes? }
 *  POST /approve-all           body { entityType?, loanId?, notes? }
 *  POST /reject-all            body { entityType?, loanId?, notes? }
 *
 * Who may review each request is decided per request in the service: an admin
 * any of them, every other user only those that change principal.
 */
export const changeRequestRouter = Router();

changeRequestRouter.get(
    "/",
    authenticate,
    validate({ query: listChangeRequestsQuerySchema }),
    controller.listPending,
);

changeRequestRouter.get(
    "/mine",
    authenticate,
    validate({ query: listChangeRequestsQuerySchema }),
    controller.listMine,
);

changeRequestRouter.get(
    "/pending-loan-ids",
    authenticate,
    controller.listPendingLoanIds,
);

changeRequestRouter.post(
    "/bulk-approve",
    authenticate,
    validate({ body: bulkIdsBodySchema }),
    controller.bulkApprove,
);

changeRequestRouter.post(
    "/bulk-reject",
    authenticate,
    validate({ body: bulkIdsBodySchema }),
    controller.bulkReject,
);

changeRequestRouter.post(
    "/approve-all",
    authenticate,
    validate({ body: allFiltersBodySchema }),
    controller.approveAll,
);

changeRequestRouter.post(
    "/reject-all",
    authenticate,
    validate({ body: allFiltersBodySchema }),
    controller.rejectAll,
);

changeRequestRouter.post(
    "/:id/approve",
    authenticate,
    validate({ params: changeRequestIdParamSchema, body: reviewBodySchema }),
    controller.approve,
);

changeRequestRouter.post(
    "/:id/reject",
    authenticate,
    validate({ params: changeRequestIdParamSchema, body: reviewBodySchema }),
    controller.reject,
);
