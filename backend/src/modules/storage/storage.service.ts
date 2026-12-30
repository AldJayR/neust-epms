import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db/client.js";
import { proposalComments } from "@/db/schema/proposal-comments.js";
import { proposalDocuments } from "@/db/schema/proposal-documents.js";
import { proposalMembers } from "@/db/schema/proposal-members.js";
import { proposals } from "@/db/schema/proposals.js";
import { users } from "@/db/schema/users.js";
import { insertAuditLog } from "@/lib/audit.js";
import { ApiError } from "@/lib/errors.js";
import { isProposalInScope } from "@/lib/scope-helpers.js";
import { supabase } from "@/lib/supabase.js";
import { type AuthUser, PROPOSAL_STATUS, ROLE_NAMES } from "@/lib/types.js";
import { createAnnotatedProposalPdf } from "@/modules/proposals/proposal-annotation-pdf.service.js";
import {
	getAvatarContentType,
	getAvatarExtension,
	PDF_CONTENT_TYPE,
	sanitizeFilename,
} from "@/services/file.service.js";
import { hashFileSha256 } from "@/services/file-integrity.service.js";
import { removeStorageObject } from "@/services/storage-cleanup.service.js";

const AVATARS_BUCKET = "avatars";

function canAccessProposalDocuments(
	user: AuthUser,
	proposal: { departmentId: number; campusId: number },
): boolean {
	return isProposalInScope(user, proposal);
}

function generateSecureStoragePath(
	proposalId: string,
	fileName: string,
): string {
	const sanitizedFilename = sanitizeFilename(fileName);
	return `proposals/${proposalId}/${randomUUID()}_${sanitizedFilename}`;
}

async function getProposal(proposalId: string) {
	const [proposal] = await db
		.select({
			proposalId: proposals.proposalId,
			title: proposals.title,
			departmentId: proposals.departmentId,
			campusId: proposals.campusId,
		})
		.from(proposals)
		.where(
			and(eq(proposals.proposalId, proposalId), isNull(proposals.archivedAt)),
		)
		.limit(1);

	if (!proposal) {
		throw new ApiError(404, "NOT_FOUND", "Proposal not found");
	}

	return proposal;
}

export async function listProposalDocuments(
	user: AuthUser,
	proposalId: string,
	page: number,
	limit: number,
) {
	const proposal = await getProposal(proposalId);
	if (!canAccessProposalDocuments(user, proposal)) {
		throw new ApiError(
			403,
			"FORBIDDEN",
			"You do not have access to documents for this proposal",
		);
	}

	const rows = await db
		.select({
			documentId: proposalDocuments.documentId,
			proposalId: proposalDocuments.proposalId,
			storagePath: proposalDocuments.storagePath,
			versionNum: proposalDocuments.versionNum,
			documentType: proposalDocuments.documentType,
			uploadedAt: proposalDocuments.uploadedAt,
		})
		.from(proposalDocuments)
		.where(eq(proposalDocuments.proposalId, proposalId))
		.orderBy(proposalDocuments.versionNum)
		.limit(limit)
		.offset((page - 1) * limit);

	return rows.map((row) => ({
		documentId: row.documentId,
		proposalId: row.proposalId,
		versionNum: row.versionNum,
		documentType: row.documentType,
		uploadedAt: row.uploadedAt.toISOString(),
	}));
}

export async function uploadProposalDocument(
	user: AuthUser,
	proposalId: string,
	file: File,
	ipAddress: string,
	documentType: "Proposal" | "Special Orders" = "Proposal",
) {
	await ensureUploadProposalDocumentAccess(user, proposalId);
	const storagePath = generateSecureStoragePath(proposalId, file.name);
	const contentHash = await hashFileSha256(file);
	const { error: uploadError } = await supabase.storage
		.from("documents")
		.upload(storagePath, file, {
			contentType: PDF_CONTENT_TYPE,
			upsert: false,
		});

	if (uploadError) {
		console.error("[upload] Proposal document upload failed:", uploadError);
		throw new ApiError(
			400,
			"UPLOAD_FAILED",
			"We couldn't upload the proposal PDF. Please try again.",
		);
	}

	let doc: typeof proposalDocuments.$inferSelect;
	try {
		doc = await db.transaction(async (tx) => {
			const [proposal] = await tx
				.select()
				.from(proposals)
				.where(
					and(
						eq(proposals.proposalId, proposalId),
						isNull(proposals.archivedAt),
					),
				)
				.for("update")
				.limit(1);
			if (!proposal || !canAccessProposalDocuments(user, proposal)) {
				throw new ApiError(
					403,
					"FORBIDDEN",
					"You cannot upload to this proposal",
				);
			}
			if (
				proposal.status !== PROPOSAL_STATUS.DRAFT &&
				proposal.status !== PROPOSAL_STATUS.RETURNED
			) {
				throw new ApiError(
					400,
					"INVALID_STATUS",
					"Proposal documents can only be changed while Draft or Returned",
				);
			}
			if (
				user.roleName !== ROLE_NAMES.DIRECTOR &&
				user.roleName !== ROLE_NAMES.SUPER_ADMIN
			) {
				const [member] = await tx
					.select({ memberId: proposalMembers.memberId })
					.from(proposalMembers)
					.where(
						and(
							eq(proposalMembers.proposalId, proposalId),
							eq(proposalMembers.userId, user.userId),
							isNull(proposalMembers.archivedAt),
						),
					)
					.limit(1);
				if (!member)
					throw new ApiError(
						403,
						"FORBIDDEN",
						"You must be an active proposal member to upload documents",
					);
			}
			const versions = await tx.execute(
				sql`SELECT COALESCE(MAX(version_num), 0) + 1 AS max_ver FROM proposal_documents WHERE proposal_id = ${proposalId} AND document_type = ${documentType}`,
			);
			const nextVersion = Number(versions[0]?.max_ver ?? 1);
			const [inserted] = await tx
				.insert(proposalDocuments)
				.values({
					proposalId,
					documentType,
					storagePath,
					versionNum: nextVersion,
					contentHash,
					uploadedBy: user.userId,
					sourceIp: ipAddress,
				})
				.returning();

			if (!inserted) {
				throw new ApiError(500, "INSERT_FAILED", "Failed to record document");
			}

			await insertAuditLog(
				{
					userId: user.userId,
					action: `Uploaded ${documentType} document v${nextVersion} for proposal ${proposalId}`,
					tableAffected: "proposal_documents",
					newValue: { contentHash, uploadedBy: user.userId },
					ipAddress,
				},
				tx,
			);

			return inserted;
		});
	} catch (error) {
		await removeStorageObject("documents", storagePath);
		throw error;
	}

	return {
		documentId: doc.documentId,
		storagePath: doc.storagePath,
		versionNum: doc.versionNum,
		documentType: doc.documentType,
	};
}

export async function ensureUploadProposalDocumentAccess(
	user: AuthUser,
	proposalId: string,
) {
	const proposal = await getProposal(proposalId);
	if (!canAccessProposalDocuments(user, proposal)) {
		throw new ApiError(
			403,
			"FORBIDDEN",
			"You do not have permission to upload documents for this proposal",
		);
	}

	if (
		user.roleName === ROLE_NAMES.DIRECTOR ||
		user.roleName === ROLE_NAMES.SUPER_ADMIN
	) {
		return;
	}

	const [member] = await db
		.select({ memberId: proposalMembers.memberId })
		.from(proposalMembers)
		.where(
			and(
				eq(proposalMembers.proposalId, proposalId),
				eq(proposalMembers.userId, user.userId),
				isNull(proposalMembers.archivedAt),
			),
		)
		.limit(1);

	if (!member) {
		throw new ApiError(
			403,
			"FORBIDDEN",
			"You must be an active proposal member to upload documents",
		);
	}
}

export async function getDocumentSignedUrl(
	user: AuthUser,
	proposalId: string,
	documentId: string,
	ipAddress: string,
) {
	const proposal = await getProposal(proposalId);
	if (!canAccessProposalDocuments(user, proposal)) {
		throw new ApiError(
			403,
			"FORBIDDEN",
			"You do not have access to documents for this proposal",
		);
	}

	const [doc] = await db
		.select({
			documentId: proposalDocuments.documentId,
			storagePath: proposalDocuments.storagePath,
		})
		.from(proposalDocuments)
		.where(
			and(
				eq(proposalDocuments.documentId, documentId),
				eq(proposalDocuments.proposalId, proposalId),
			),
		)
		.limit(1);

	if (!doc) {
		throw new ApiError(404, "NOT_FOUND", "Document not found");
	}

	const { data, error } = await supabase.storage
		.from("documents")
		.createSignedUrl(doc.storagePath, 3600);

	if (error || !data) {
		throw new ApiError(500, "URL_FAILED", "Failed to generate signed URL");
	}

	await insertAuditLog({
		userId: user.userId,
		action: `Downloaded signed URL for document ${documentId} (proposal ${proposalId})`,
		tableAffected: "proposal_documents",
		ipAddress,
	});

	return { url: data.signedUrl };
}

export async function getAnnotatedProposalDocument(
	user: AuthUser,
	proposalId: string,
	documentId: string,
	ipAddress: string,
) {
	const proposal = await getProposal(proposalId);
	if (!canAccessProposalDocuments(user, proposal)) {
		throw new ApiError(
			403,
			"FORBIDDEN",
			"You do not have access to documents for this proposal",
		);
	}

	const [document] = await db
		.select({
			documentId: proposalDocuments.documentId,
			storagePath: proposalDocuments.storagePath,
			versionNum: proposalDocuments.versionNum,
			documentType: proposalDocuments.documentType,
		})
		.from(proposalDocuments)
		.where(
			and(
				eq(proposalDocuments.documentId, documentId),
				eq(proposalDocuments.proposalId, proposalId),
			),
		)
		.limit(1);

	if (!document) {
		throw new ApiError(404, "NOT_FOUND", "Document not found");
	}

	const [{ data: source, error: downloadError }, commentRows] =
		await Promise.all([
			supabase.storage.from("documents").download(document.storagePath),
			db
				.select({
					content: proposalComments.content,
					annotationJson: proposalComments.annotationJson,
					createdAt: proposalComments.createdAt,
					firstName: users.firstName,
					lastName: users.lastName,
				})
				.from(proposalComments)
				.innerJoin(users, eq(proposalComments.userId, users.userId))
				.where(eq(proposalComments.documentId, documentId))
				.orderBy(proposalComments.createdAt),
		]);

	if (downloadError || !source) {
		throw new ApiError(500, "DOWNLOAD_FAILED", "Failed to download source PDF");
	}

	let bytes: Uint8Array;
	try {
		bytes = await createAnnotatedProposalPdf(
			new Uint8Array(await source.arrayBuffer()),
			commentRows.map((comment) => ({
				content: comment.content,
				authorName: `${comment.firstName} ${comment.lastName}`.trim(),
				createdAt: comment.createdAt.toISOString(),
				annotationJson: comment.annotationJson,
			})),
		);
	} catch (error) {
		console.error("[proposal-annotation] Failed to generate PDF", error);
		throw new ApiError(
			500,
			"ANNOTATION_FAILED",
			"Failed to generate annotated PDF",
		);
	}

	await insertAuditLog({
		userId: user.userId,
		action: `Downloaded annotated document ${documentId} (proposal ${proposalId})`,
		tableAffected: "proposal_documents",
		ipAddress,
	});

	return {
		bytes,
		fileName: sanitizeFilename(
			`${proposal.title}_${document.documentType === "Special Orders" ? "special_orders" : "proposal"}_annotated_v${document.versionNum}.pdf`,
		),
	};
}

function getManagedAvatarPath(avatarUrl: string | null): string | null {
	if (!avatarUrl) return null;
	const marker = `/storage/v1/object/public/${AVATARS_BUCKET}/`;
	const markerIndex = avatarUrl.indexOf(marker);
	return markerIndex === -1
		? null
		: avatarUrl.slice(markerIndex + marker.length);
}

export async function uploadUserAvatar(
	user: AuthUser,
	file: File,
	ipAddress: string,
) {
	const extension = await getAvatarExtension(file);
	if (!extension) {
		throw new ApiError(
			422,
			"INVALID_AVATAR",
			"Avatar must be a valid JPEG, PNG, or WebP image",
		);
	}

	const [current] = await db
		.select({ avatarUrl: users.avatarUrl })
		.from(users)
		.where(eq(users.userId, user.userId))
		.limit(1);

	if (!current) {
		throw new ApiError(404, "NOT_FOUND", "User profile not found");
	}

	const storagePath = `users/${user.userId}/${randomUUID()}.${extension}`;
	const bucket = supabase.storage.from(AVATARS_BUCKET);
	const { error: uploadError } = await bucket.upload(storagePath, file, {
		contentType: getAvatarContentType(extension),
		upsert: false,
	});

	if (uploadError) {
		throw new ApiError(400, "UPLOAD_FAILED", "Unable to upload avatar");
	}

	const avatarUrl = bucket.getPublicUrl(storagePath).data.publicUrl;
	let previousUrl: string | null;
	try {
		previousUrl = await db.transaction(async (tx) => {
			const [latest] = await tx
				.select({ avatarUrl: users.avatarUrl })
				.from(users)
				.where(and(eq(users.userId, user.userId), isNull(users.archivedAt)))
				.for("update")
				.limit(1);
			if (!latest)
				throw new ApiError(404, "NOT_FOUND", "User profile not found");
			await tx
				.update(users)
				.set({ avatarUrl, updatedAt: new Date() })
				.where(eq(users.userId, user.userId));
			await insertAuditLog(
				{
					userId: user.userId,
					action: "Updated profile avatar",
					tableAffected: "users",
					ipAddress,
				},
				tx,
			);
			return latest.avatarUrl;
		});
	} catch (error) {
		await removeStorageObject(AVATARS_BUCKET, storagePath);
		throw error;
	}
	const previousPath = getManagedAvatarPath(previousUrl);
	if (previousPath && previousPath !== storagePath) {
		await removeStorageObject(AVATARS_BUCKET, previousPath);
	}

	return { avatarUrl };
}
