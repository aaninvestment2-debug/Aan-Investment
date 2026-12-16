import type { RequestHandler } from "express";
import multer from "multer";
import { BadRequestError } from "../../common/errors";
import { actorFrom } from "../../common/http/actor";
import {
  getImportFileUrl,
  uploadWorkbook,
  getImports,
  getLedgerPage,
  previewImports,
  requestPostImports,
  requestRemoveImport,
} from "./kpi-ledger.service";
import type { ImportHistoriesInput } from "./kpi-ledger.types";

const MAX_WORKBOOK_BYTES = 10 * 1024 * 1024; // 10 MB — a ledger workbook is usually well under 1 MB.

const workbookUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_WORKBOOK_BYTES } }).single("file");

/** Multipart "file" → req.file, with size and missing-file errors as 400s the user can read. */
export const receiveWorkbook: RequestHandler = (req, res, next) => {
  workbookUpload(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return next(new BadRequestError("The file is larger than 10 MB. Remove sheets you don't need and try again."));
    }
    if (err) return next(err);
    if (!req.file) return next(new BadRequestError("Choose an Excel file to upload."));
    next();
  });
};

/** POST /:loanId/workbook — read an uploaded workbook's sheets and keep the original. */
export const upload: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    res.status(201).json({ success: true, data: await uploadWorkbook(loanId, req.file!) });
  } catch (err) {
    next(err);
  }
};

/** GET /:loanId/imports/:importId/file — a short-lived download link for the import's original workbook. */
export const fileUrl: RequestHandler = async (req, res, next) => {
  try {
    const { loanId, importId } = req.valid!.params as { loanId: string; importId: string };
    res.json({ success: true, data: await getImportFileUrl(loanId, importId) });
  } catch (err) {
    next(err);
  }
};

/** POST /:loanId/imports/preview — what posting these histories (one per borrower) would do. Writes nothing. */
export const preview: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const { histories } = req.valid!.body as ImportHistoriesInput;
    res.json({ success: true, data: await previewImports(loanId, histories) });
  } catch (err) {
    next(err);
  }
};

/** POST /:loanId/imports — post the histories into their borrowers' ledgers together, locking every entry posted. */
export const create: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const { histories } = req.valid!.body as ImportHistoriesInput;
    const result = await requestPostImports(loanId, histories, actorFrom(req));
    res.status(201).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

/** GET /:loanId/imports — the imports posted to this loan. */
export const list: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    res.json({ success: true, data: await getImports(loanId) });
  } catch (err) {
    next(err);
  }
};

/** DELETE /:loanId/imports/:importId — remove an import and everything it posted. */
export const remove: RequestHandler = async (req, res, next) => {
  try {
    const { loanId, importId } = req.valid!.params as { loanId: string; importId: string };
    const result = await requestRemoveImport(loanId, importId, actorFrom(req));
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
};

/** GET /:loanId?page=&limit= — the imported rows exactly as the sheets showed them. */
export const getPaginatedLedger: RequestHandler = async (req, res, next) => {
  try {
    const { loanId } = req.valid!.params as { loanId: string };
    const { page, limit } = req.valid!.query as { page: number; limit: number };
    res.json({ success: true, data: await getLedgerPage(loanId, page, limit) });
  } catch (err) {
    next(err);
  }
};
