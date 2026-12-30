export const MAX_PDF_UPLOAD_BYTES = 50 * 1024 * 1024;
export const PDF_CONTENT_TYPE = "application/pdf";

export function sanitizeFilename(fileName: string): string {
	const normalized = fileName
		.normalize("NFKD")
		.replace(/[^a-zA-Z0-9._-]/g, "_")
		.replace(/_+/g, "_")
		.replace(/^_+|_+$/g, "");

	const fallback = "document.pdf";
	const candidate = normalized.length > 0 ? normalized : fallback;

	return candidate.toLowerCase().endsWith(".pdf")
		? candidate
		: `${candidate}.pdf`;
}

/** Extract the display name from current or legacy proposal storage paths. */
export function getProposalDocumentFilename(storagePath: string): string {
	const rawName = storagePath.split("/").pop() || storagePath;
	return rawName.replace(
		/^(?:v\d+_\d+_)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}_/i,
		"",
	);
}

export async function isPdfFile(file: File): Promise<boolean> {
	const isPdfMime =
		file.type === "application/pdf" || file.type === "application/x-pdf";
	const isGenericPdfFallback =
		(file.type === "" || file.type === "application/octet-stream") &&
		file.name.toLowerCase().endsWith(".pdf");
	if ((!isPdfMime && !isGenericPdfFallback) || file.size < 5) return false;

	const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
	return (
		header[0] === 0x25 &&
		header[1] === 0x50 &&
		header[2] === 0x44 &&
		header[3] === 0x46 &&
		header[4] === 0x2d
	);
}

export type AvatarExtension = "jpg" | "png" | "webp";

const AVATAR_CONTENT_TYPES: Record<AvatarExtension, string> = {
	jpg: "image/jpeg",
	png: "image/png",
	webp: "image/webp",
};

export function getAvatarContentType(extension: AvatarExtension): string {
	return AVATAR_CONTENT_TYPES[extension];
}

export async function getAvatarExtension(
	file: File,
): Promise<AvatarExtension | null> {
	const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());

	if (
		file.type === "image/jpeg" &&
		header[0] === 0xff &&
		header[1] === 0xd8 &&
		header[2] === 0xff
	) {
		return "jpg";
	}

	if (
		file.type === "image/png" &&
		header[0] === 0x89 &&
		header[1] === 0x50 &&
		header[2] === 0x4e &&
		header[3] === 0x47 &&
		header[4] === 0x0d &&
		header[5] === 0x0a &&
		header[6] === 0x1a &&
		header[7] === 0x0a
	) {
		return "png";
	}

	if (
		file.type === "image/webp" &&
		String.fromCharCode(...header.slice(0, 4)) === "RIFF" &&
		String.fromCharCode(...header.slice(8, 12)) === "WEBP"
	) {
		return "webp";
	}

	return null;
}
