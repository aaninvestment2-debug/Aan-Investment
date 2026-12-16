
import { createWorker, PSM } from "tesseract.js";
import {
    extractByDocumentType,
    type OcrDocumentType,
} from "./ocr.extractors";
import { OcrError } from "./ocr.errors";
import { extractFromPdf } from "./ocr.pdf";

async function recognizeImage(fileBuffer: Buffer): Promise<string> {
    const worker = await createWorker("eng");

    try {
        await worker.setParameters({
            tessedit_pageseg_mode: PSM.SPARSE_TEXT,
        });

        const {
            data: { text },
        } = await worker.recognize(fileBuffer);

        return text;
    } finally {
        await worker.terminate();
    }
}

export async function extractDocumentData(
    fileBuffer: Buffer,
    documentType: OcrDocumentType,
    mimeType: string = "image/jpeg",
): Promise<{ extractedValue: string | null; rawText: string }> {
    try {
        if (mimeType === "application/pdf") {
            return await extractFromPdf(
                fileBuffer,
                (text) => extractByDocumentType(documentType, text),
                recognizeImage,
            );
        }

        const text = await recognizeImage(fileBuffer);

        return {
            extractedValue: extractByDocumentType(documentType, text),
            rawText: text,
        };
    } catch (cause) {
        throw new OcrError("OCR recognition failed.", cause);
    }
}
