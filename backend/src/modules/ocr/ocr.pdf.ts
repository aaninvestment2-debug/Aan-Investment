
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const MAX_PDF_PAGES = 3;
const MAX_RENDER_DIMENSION = 2500;

export async function extractFromPdf(
    fileBuffer: Buffer,
    extractValue: (text: string) => string | null,
    recognizeImage: (image: Buffer) => Promise<string>,
): Promise<{ extractedValue: string | null; rawText: string }> {
    const loadingTask = getDocument({
    data: new Uint8Array(fileBuffer),
});

    try {
        const pdf = await loadingTask.promise;
        const pageCount = Math.min(pdf.numPages, MAX_PDF_PAGES);

//         console.log("[PDF INFO]", {
//     totalPages: pdf.numPages,
//     processingPages: pageCount,
//     fileSize: fileBuffer.length,
//     isPdf: fileBuffer.subarray(0, 5).toString() === "%PDF-",
// });

        let rawText = "";

        // First try extracting embedded PDF text.
        for (let i = 1; i <= pageCount; i++) {
            const page = await pdf.getPage(i);

            try {
                const content = await page.getTextContent();

//                 console.log("[PDF ITEMS]", {
//     page: i,
//     totalItems: content.items.length,
//     textItems: content.items.filter(
//         (item) => "str" in item
//     ).length,
// });

                const text = content.items
                    .map((item) =>
                        "str" in item
                            ? item.str + (item.hasEOL ? "\n" : " ")
                            : ""
                    )
                    .join("");

                rawText += text + "\n";

//                 console.log("[PDF TEXT]", {
//     page: i,
//     characters: text.length,
//     pattern: text.replace(/\d/g, "9")
//         .replace(/[^\s9]/g, "X"),
// });

                const extractedValue = extractValue(text);

                if (extractedValue) {
                    return { extractedValue, rawText };
                }
            } finally {
                page.cleanup();
            }
        }

        // If no number was found, render pages and run OCR.
        for (let i = 1; i <= pageCount; i++) {
            const page = await pdf.getPage(i);

            try {
                const baseViewport = page.getViewport({ scale: 1 });

                const scale =
    MAX_RENDER_DIMENSION /
    Math.max(baseViewport.width, baseViewport.height);

                const viewport = page.getViewport({ scale });

                const canvas = createCanvas(
                    Math.ceil(viewport.width),
                    Math.ceil(viewport.height),
                );

                const context = canvas.getContext("2d");
                context.fillStyle = "#FFFFFF";
context.fillRect(0, 0, canvas.width, canvas.height);

                await page.render({
    canvasContext: context,
    viewport,
    canvas,
    background: "#FFFFFF",
} as unknown as Parameters<typeof page.render>[0]).promise;

                const imageBuffer = canvas.toBuffer("image/png");
                const text = await recognizeImage(imageBuffer);

                rawText += text + "\n";

//                 console.log("[PDF OCR]", {
//     page: i,
//     characters: text.length,
//     pattern: text.replace(/\d/g, "9")
//         .replace(/[^\s9]/g, "X"),
// });

                const extractedValue = extractValue(text);

                if (extractedValue) {
                    return { extractedValue, rawText };
                }
            } finally {
                page.cleanup();
            }
        }

        return { extractedValue: null, rawText };
    } finally {
        await loadingTask.destroy();
    }
}
