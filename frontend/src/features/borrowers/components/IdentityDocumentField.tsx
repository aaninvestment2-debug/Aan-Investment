import { useState, type ChangeEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  deleteIdentityDocument,
  downloadIdentityDocument,
  uploadIdentityDocument,
  viewIdentityDocument,
  type IdentityDocumentKind,
} from "../identityDocumentApi";
import { OCR_DOCUMENT_TYPE_FOR_KIND, type StoredIdentityDocument } from "../BorrowerDocumentsContext";
import { extractDocumentData } from "../../ocr/api";

/** Photos only. The backend enforces the same allowlist and a 10 MB cap. */
const ACCEPTED_FILE_TYPES = ".jpg,.jpeg,.png,.pdf";

/**
 * Formats OCR can read. Same list as the picker allows - `accept` is only a
 * hint to the file dialog and can be bypassed, so this still has to be checked.
 */
const OCR_READABLE_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "application/pdf",
]);

/**
 * Compact upload control nested inside an `IdentityFieldGroup` (so it renders
 * no label of its own - the group's heading already says which document this is).
 *
 * Create mode (no `borrowerId`): the file is held in memory and uploaded by the
 * caller once the borrower exists. Edit mode (`borrowerId` set): the file
 * uploads immediately, and any stored scan is shown for view, download or removal.
 *
 * Picking a photo also sends a copy for OCR, reported upward via
 * `onOcrSuggestion` so the group can offer it as a suggestion. That runs
 * alongside the upload and never gates it: OCR failing has no effect on whether
 * the file is stored, and is not surfaced - the user can always just type the
 * number.
 *
 * Uploading is always optional - this control never renders a required input.
 */
export function IdentityDocumentField({
  kind,
  borrowerId,
  storedDoc,
  pendingFile,
  onPendingFileChange,
  onOcrSuggestion,
}: {
  kind: IdentityDocumentKind;
  borrowerId?: string;
  storedDoc?: StoredIdentityDocument;
  pendingFile?: File | null;
  onPendingFileChange?: (file: File | null) => void;
  onOcrSuggestion?: (value: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const [viewError, setViewError] = useState<string | null>(null);

  const uploadMutation = useMutation({
    mutationFn: (file: File) => uploadIdentityDocument(borrowerId!, kind, file),
    // The scan is a document like any other, so every document list moves too.
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["borrower", borrowerId] });
      queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteIdentityDocument(borrowerId!, kind),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["borrower", borrowerId] });
      queryClient.invalidateQueries({ queryKey: ["documents"] });
    },
  });

  /**
   * Best-effort, and deliberately silent on failure: a read that finds nothing,
   * errors, or gets an unreadable format simply produces no suggestion.
   */
  function runOcr(file: File) {
    if (!onOcrSuggestion || !OCR_READABLE_TYPES.has(file.type)) return;

    extractDocumentData(file, OCR_DOCUMENT_TYPE_FOR_KIND[kind])
      .then(({ extractedValue }) => onOcrSuggestion(extractedValue))
      .catch(() => onOcrSuggestion(null));
  }

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    // Reset so re-picking the same filename still fires a change event.
    e.target.value = "";
    if (!file) return;

    if (borrowerId) uploadMutation.mutate(file);
    else onPendingFileChange?.(file);

    runOcr(file);
  }

  function clearFile() {
    onOcrSuggestion?.(null);
    if (borrowerId) deleteMutation.mutate();
    else onPendingFileChange?.(null);
  }

  function handleView() {
    setViewError(null);

    if (borrowerId && storedDoc) {
      viewIdentityDocument(borrowerId, kind).catch((error) =>
        setViewError(error instanceof Error ? error.message : "Couldn't open this document."),
      );
      return;
    }

    // Not uploaded yet - preview the file straight out of browser memory. No
    // await here, so the click's user-gesture context is intact and the popup
    // blocker stays quiet.
    if (!pendingFile) return;
    const objectUrl = URL.createObjectURL(pendingFile);
    const tab = window.open(objectUrl, "_blank");
    if (!tab) {
      URL.revokeObjectURL(objectUrl);
      setViewError("Allow pop-ups for this site to preview the file.");
      return;
    }
    // Revoking immediately would race the new tab's own load of the blob.
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }

  const displayName = borrowerId ? storedDoc?.name ?? storedDoc?.path : pendingFile?.name;
  const hasFile = borrowerId ? Boolean(storedDoc) : Boolean(pendingFile);

  return (
    <div>
      {hasFile ? (
        <div className="flex items-center justify-between gap-2 rounded-md bg-emerald-50 px-2.5 py-1.5 text-sm">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-emerald-600">&#10003;</span>
            <span className="truncate text-slate-700">{displayName}</span>
          </span>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="text-xs text-slate-500 underline" onClick={handleView}>
              View
            </button>
            {borrowerId && storedDoc && (
              <button
                type="button"
                className="text-xs text-slate-500 underline"
                onClick={() => downloadIdentityDocument(borrowerId, kind, storedDoc.name ?? `${kind}-document`)}
              >
                Download
              </button>
            )}
            <button
              type="button"
              className="text-xs text-red-600 underline"
              onClick={clearFile}
              disabled={deleteMutation.isPending}
            >
              Remove
            </button>
          </div>
        </div>
      ) : (
        <input
          type="file"
          accept={ACCEPTED_FILE_TYPES}
          onChange={handleFileChange}
          disabled={uploadMutation.isPending}
          className="block w-full text-xs text-slate-500 file:mr-2 file:rounded-md file:border-0 file:bg-slate-900 file:px-2.5 file:py-1 file:text-xs file:text-white"
        />
      )}

      {uploadMutation.isPending && <p className="mt-1 text-xs text-slate-400">Uploading&hellip;</p>}
      {uploadMutation.isError && (
        <p className="mt-1 text-xs text-red-600">
          {uploadMutation.error instanceof Error ? uploadMutation.error.message : "Upload failed."}
        </p>
      )}
      {deleteMutation.isError && (
        <p className="mt-1 text-xs text-red-600">
          {deleteMutation.error instanceof Error ? deleteMutation.error.message : "Couldn't remove this document."}
        </p>
      )}
      {viewError && <p className="mt-1 text-xs text-red-600">{viewError}</p>}
    </div>
  );
}
