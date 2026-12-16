import { apiRequest } from "../../lib/api";
import type {
  ImportPreview,
  ImportSheetPayload,
  LedgerImportSummary,
  PaginatedKpiLedger,
  PendingChangeRequest,
  PostedImports,
  UploadedWorkbook,
} from "./types";

interface Envelope<T> {
  success: true;
  data: T;
}

/** Upload a workbook: the server reads its ledger sheets and keeps the original for download. */
export async function uploadWorkbook(loanId: string, file: File): Promise<UploadedWorkbook> {
  const form = new FormData();
  form.append("file", file);
  const res = await apiRequest<Envelope<UploadedWorkbook>>(`/kpi-ledger/${loanId}/workbook`, { method: "POST", body: form });
  return res.data;
}

/** What posting these histories (one per borrower) would do — one preview each, in the same order. Writes nothing. */
export async function previewImports(loanId: string, histories: ImportSheetPayload[]): Promise<ImportPreview[]> {
  const res = await apiRequest<Envelope<ImportPreview[]>>(`/kpi-ledger/${loanId}/imports/preview`, {
    method: "POST",
    body: JSON.stringify({ histories }),
  });
  return res.data;
}

/**
 * Post the histories into their borrowers' ledgers, all together. Refused
 * unless every preview is clean. An admin's post applies at once (`result`);
 * an employee's waits, whole, for an admin's approval (`pendingChangeRequest`).
 */
export async function postImports(
  loanId: string,
  histories: ImportSheetPayload[],
): Promise<{ result: PostedImports | null; pendingChangeRequest: PendingChangeRequest | null }> {
  const res = await apiRequest<Envelope<{ result: PostedImports | null; pendingChangeRequest: PendingChangeRequest | null }>>(
    `/kpi-ledger/${loanId}/imports`,
    { method: "POST", body: JSON.stringify({ histories }) },
  );
  return res.data;
}

export async function listImports(loanId: string): Promise<LedgerImportSummary[]> {
  const res = await apiRequest<Envelope<LedgerImportSummary[]>>(`/kpi-ledger/${loanId}/imports`);
  return res.data;
}

/** Remove an import and every ledger entry it posted — at once for an admin, after approval for an employee. */
export async function removeImport(
  loanId: string,
  importId: string,
): Promise<{ removed: boolean; pendingChangeRequest: PendingChangeRequest | null }> {
  const res = await apiRequest<Envelope<{ removed: boolean; pendingChangeRequest: PendingChangeRequest | null }>>(
    `/kpi-ledger/${loanId}/imports/${importId}`,
    { method: "DELETE" },
  );
  return res.data;
}

/** A short-lived link that downloads the import's original workbook. */
export async function getImportFileUrl(loanId: string, importId: string): Promise<string> {
  const res = await apiRequest<Envelope<{ url: string }>>(`/kpi-ledger/${loanId}/imports/${importId}/file`);
  return res.data.url;
}

/** The imported rows exactly as the sheets showed them, 30 at a time. */
export async function getKpiLedger(loanId: string, page = 1, limit = 30): Promise<PaginatedKpiLedger> {
  const res = await apiRequest<Envelope<PaginatedKpiLedger>>(`/kpi-ledger/${loanId}?page=${page}&limit=${limit}`);
  return res.data;
}
