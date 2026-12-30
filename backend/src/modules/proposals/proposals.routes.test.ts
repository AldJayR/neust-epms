/**
 * Integration tests for proposals.routes.ts
 *
 * Tests the full proposal lifecycle state machine,
 * conflict-of-interest rules (EC-01), and RBAC enforcement.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { db } from "@/db/client.js";
import {
	setMockUser,
	MOCK_USERS,
	createMockProposal,
	mockSelectChain,
	mockMutationChain,
	mockTransaction,
} from "../../../test/helpers.js";
import baseApp from "./index.js";
import { OpenAPIHono } from "@hono/zod-openapi";
import { authMiddleware } from "@/middleware/auth.js";
import { installApiErrorHandler } from "@/lib/errors.js";
import { createProposalInTransaction } from "./proposals.service.js";
import { createNotification, getUserIdsByRole } from "@/lib/notification.helpers.js";

vi.mock("@/lib/notification.helpers.js", () => ({
	createNotification: vi.fn().mockResolvedValue(undefined),
	getUserIdsByRole: vi.fn().mockResolvedValue([]),
}));

const app = new OpenAPIHono();
app.use("*", authMiddleware);
app.route("/", baseApp);
installApiErrorHandler(app);

const PROPOSAL_ID = "eeeeeeee-5555-4555-8555-eeeeeeeeeeee";

beforeEach(() => {
	vi.mocked(db.select).mockReset();
	vi.mocked(db.insert).mockReset();
	vi.mocked(db.update).mockReset();
	setMockUser(MOCK_USERS.faculty);
	vi.mocked(db.transaction).mockImplementation(async (callback) => callback(db as never));
});

describe("GET /proposals", () => {
	it("should return a list of proposals", async () => {
		const mockProposal = createMockProposal();
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([]) as never) // leaderSubquery
			.mockReturnValueOnce(mockSelectChain([]) as never) // userMemberSubquery
			.mockReturnValueOnce(mockSelectChain([mockProposal]) as never) // items
			.mockReturnValueOnce(mockSelectChain([{ value: 1 }]) as never) // count
			.mockReturnValueOnce(mockSelectChain([]) as never); // extension services

		const res = await app.request("/proposals");
		expect(res.status).toBe(200);

		const body = await res.json();
		expect(body.items).toHaveLength(1);
		expect(body.total).toBe(1);
	});

	it("should return empty list when no proposals exist", async () => {
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never);

		const res = await app.request("/proposals");
		expect(res.status).toBe(200);

		const body = await res.json();
		expect(body.items).toHaveLength(0);
		expect(body.total).toBe(0);
	});

	it("should reject an unsupported status filter", async () => {
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never);

		const res = await app.request("/proposals?status=Unknown");

		expect(res.status).toBe(400);
	});
});

describe("GET /proposals/:id", () => {
	it("should return 404 when proposal not found", async () => {
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never);

		const res = await app.request(`/proposals/${PROPOSAL_ID}`);
		expect(res.status).toBe(404);
	});

	it("should return proposal when found", async () => {
		const mock = createMockProposal();
		vi.mocked(db.select).mockReturnValue(mockSelectChain([mock]) as never);

		const res = await app.request(`/proposals/${PROPOSAL_ID}`);
		expect(res.status).toBe(200);

		const body = await res.json();
		expect(body.title).toBe("Community Health Extension Program");
	});
});

describe("POST /proposals", () => {
	it("should create a proposal with transaction", async () => {
		const mock = createMockProposal();
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never); // duplicate title check → no match
		vi.mocked(db.transaction).mockImplementation(
			mockTransaction(mock) as never,
		);

		const res = await app.request("/proposals", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				campusId: 1,
				departmentId: 1,
				title: "Test Proposal",
				bannerProgramId: 1,
				projectLocale: "Test City",
				extensionServiceIds: [1],
			}),
		});

		expect(res.status).toBe(201);
	});

	it("should reject non-numeric budgets", async () => {
		const res = await app.request("/proposals", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				campusId: 1,
				departmentId: 1,
				title: "Test Proposal",
				bannerProgramId: 1,
				projectLocale: "Test City",
				extensionServiceIds: [1],
				budgetPartner: "not-a-number",
				budgetNeust: "25000.00",
			}),
		});

		expect(res.status).toBe(400);
	});

	it("should reject negative budgets", async () => {
		const res = await app.request("/proposals", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				campusId: 1,
				departmentId: 1,
				title: "Test Proposal",
				bannerProgramId: 1,
				projectLocale: "Test City",
				extensionServiceIds: [1],
				budgetPartner: -1,
				budgetNeust: 25000,
			}),
		});

		expect(res.status).toBe(400);
	});

	it.each(["faculty", "retChair"] as const)("stores %s submissions without bypassing Chair endorsement", async (role) => {
		const proposal = createMockProposal();
		const proposalInsert = mockMutationChain([proposal]);
		const serviceInsert = mockMutationChain([]);
		const insert = vi
			.fn()
			.mockReturnValueOnce(proposalInsert)
			.mockReturnValueOnce(mockMutationChain([]))
			.mockReturnValueOnce(serviceInsert)
			.mockReturnValueOnce(mockMutationChain([]));
		let selectCallCount = 0;
		const tx = {
			insert,
			update: vi.fn(() => mockMutationChain([])),
			select: vi.fn(() => {
				selectCallCount++;
				if (selectCallCount === 3) return mockSelectChain([{ userId: MOCK_USERS[role].userId }]);
				if (selectCallCount === 4) return mockSelectChain([]);
				if (selectCallCount === 5) return mockSelectChain([{ sectorId: 1 }]);
				return selectCallCount === 1
					? mockSelectChain([
							{
								bannerProgramId: 1,
								programName: "Test Program",
								programCampusId: 1,
								programDepartmentId: 1,
								isMainCampus: true,
							},
						])
					: mockSelectChain([
							{ extensionServiceId: 1 },
							{ extensionServiceId: 3 },
						]);
			}),
		} as never;

		await createProposalInTransaction(
			tx,
			{
				campusId: 1,
				departmentId: 1,
				title: "Test Proposal",
				bannerProgramId: 1,
				projectLocale: "Test City",
				extensionServiceIds: [1, 3],
				sectorIds: [1],
			},
			MOCK_USERS[role],
		);

		expect(insert).toHaveBeenCalledTimes(4);
		expect(proposalInsert.values).toHaveBeenCalledWith(expect.objectContaining({
			bypassedRetChair: false,
			status: "Draft",
		}));
		expect(serviceInsert.values).toHaveBeenCalledWith([
			{ proposalId: proposal.proposalId, extensionServiceId: 1 },
			{ proposalId: proposal.proposalId, extensionServiceId: 3 },
		],
		);
	});
});

describe("POST /proposals/:id/submit", () => {
	it("should allow submission of a Draft proposal", async () => {
		const mock = createMockProposal({ status: "Draft", projectRole: "Project Leader" });
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal
			.mockReturnValueOnce(mockSelectChain([{ memberId: "leader" }]) as never)
			.mockReturnValueOnce(
				mockSelectChain([
					{ documentId: "document", documentType: "Proposal" },
					{ documentId: "special-order", documentType: "Special Orders" },
				]) as never,
			)
			.mockReturnValueOnce(mockSelectChain([{ projectRole: "Project Leader" }]) as never)
			.mockReturnValueOnce(mockSelectChain([{ sectorId: 1 }]) as never)
			.mockReturnValueOnce(mockSelectChain([{ sdgId: 1 }]) as never)
			.mockReturnValueOnce(mockSelectChain([{ extensionServiceId: 1 }]) as never)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // target dates and banner
			.mockReturnValueOnce(mockSelectChain([{ documentId: "document" }]) as never) // latest Proposal
			.mockReturnValueOnce(mockSelectChain([{ documentId: "special-order" }]) as never) // latest Special Orders
			.mockReturnValueOnce(mockSelectChain([]) as never) // no prior submission
			.mockReturnValueOnce(mockSelectChain([]) as never); // no revision requests
		vi.mocked(db.insert).mockReturnValue(mockMutationChain([{ submissionId: "submission" }]) as never);
		vi.mocked(db.update).mockReturnValue(mockMutationChain([mock]) as never);

		const res = await app.request(`/proposals/${PROPOSAL_ID}/submit`, {
			method: "POST",
		});

		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.message).toContain("submitted");
	});

	it("should reject submission of an already Submitted proposal", async () => {
		const mock = createMockProposal({ status: "Pending Review" });
		vi.mocked(db.select).mockReturnValue(mockSelectChain([mock]) as never);

		const res = await app.request(`/proposals/${PROPOSAL_ID}/submit`, {
			method: "POST",
		});

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error.code).toBe("INVALID_STATUS");
	});
});

describe("POST /proposals/:id/endorsement", () => {
	it.each(["faculty", "retChair", "director", "superAdmin"] as const)(
		"does not accept the removed upload route for %s",
		async (role) => {
			setMockUser(MOCK_USERS[role]);
			const body = new FormData();
			body.set("file", new File(["%PDF-1.4\n"], "endorsement.pdf", { type: "application/pdf" }));

			const response = await app.request(`/proposals/${PROPOSAL_ID}/endorsement`, {
				method: "POST",
				body,
			});

			expect(response.status).toBe(404);
			expect(db.transaction).not.toHaveBeenCalled();
			expect(db.insert).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled();
			expect(createNotification).not.toHaveBeenCalled();
		},
	);
});

describe("POST /proposals/:id/review", () => {
	it.each(["Response needed", "Awaiting verification", "Further revision needed"])(
		"blocks Chair endorsement when a revision is %s",
		async (status) => {
			setMockUser(MOCK_USERS.retChair);
			const proposal = createMockProposal({
				status: "Pending Review",
				departmentId: MOCK_USERS.retChair.departmentId,
			});
			vi.mocked(db.select)
				.mockReturnValueOnce(mockSelectChain([proposal]) as never)
				.mockReturnValueOnce(mockSelectChain([{ requestId: "outstanding", status }]) as never);

			const response = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ decision: "Endorsed" }),
			});

			expect(response.status).toBe(409);
			expect((await response.json()).error.code).toBe("UNVERIFIED_REVISIONS");
			expect(db.insert).not.toHaveBeenCalled();
			expect(db.update).not.toHaveBeenCalled();
			expect(createNotification).not.toHaveBeenCalled();
		},
	);

	it("allows a Chair to directly endorse their own submission without a document", async () => {
		setMockUser(MOCK_USERS.retChair);
		vi.mocked(getUserIdsByRole).mockResolvedValueOnce([MOCK_USERS.director.userId]);
		const proposal = createMockProposal({
			status: "Pending Review",
			departmentId: MOCK_USERS.retChair.departmentId,
			userId: MOCK_USERS.retChair.userId,
			projectRole: "Project Leader",
			bypassedRetChair: true,
		});
		const review = { reviewId: "review-1", reviewedAt: new Date() };
		vi.mocked(db.select)
			.mockReturnValue(mockSelectChain([proposal]) as never)
			.mockReturnValueOnce(mockSelectChain([proposal]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never) // no unresolved revisions
			.mockReturnValueOnce(mockSelectChain([{ submissionId: "current-submission" }]) as never); // latest submission
		vi.mocked(db.transaction).mockImplementation(async (callback) => callback({
			select: db.select,
			insert: vi.fn(() => mockMutationChain([review])),
			update: vi.fn(() => mockMutationChain([proposal])),
		} as never));
		const response = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Endorsed" }),
		});
		expect(response.status).toBe(200);
		expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({
			recipientId: MOCK_USERS.director.userId,
			title: "Proposal Awaiting Approval",
			sendEmail: true,
		}));
	});

	it("should allow RET Chair to endorse a Submitted proposal", async () => {
		setMockUser(MOCK_USERS.retChair);
		const mock = createMockProposal({
			status: "Pending Review",
			departmentId: MOCK_USERS.retChair.departmentId,
		});
		const review = { reviewId: "review-1", reviewedAt: new Date() };
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never) // no unresolved revisions
			.mockReturnValueOnce(mockSelectChain([]) as never) // latest submission
			.mockReturnValueOnce(mockSelectChain([]) as never) // getLeaderUserId
			.mockReturnValueOnce(mockSelectChain([mock]) as never); // proposal title for notification
		vi.mocked(db.insert).mockReturnValue(mockMutationChain([review]) as never);
		vi.mocked(db.update).mockReturnValue(mockMutationChain([mock]) as never);
		const res = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Endorsed" }),
		});

		expect(res.status).toBe(200);
	});

	it("should allow Director to approve an Endorsed proposal", async () => {
		setMockUser(MOCK_USERS.director);
		const mock = createMockProposal({ status: "Endorsed" });
		const review = { reviewId: "review-1", reviewedAt: new Date() };
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never) // isProjectLeader → not a leader
			.mockReturnValueOnce(mockSelectChain([]) as never) // no unresolved revisions
			.mockReturnValueOnce(mockSelectChain([]) as never) // latest submission
			.mockReturnValueOnce(mockSelectChain([]) as never) // existing project check
			.mockReturnValueOnce(mockSelectChain([]) as never) // getLeaderUserId
			.mockReturnValueOnce(mockSelectChain([mock]) as never); // proposal title
		vi.mocked(db.insert).mockReturnValue(mockMutationChain([review]) as never);
		vi.mocked(db.update).mockReturnValue(mockMutationChain([mock]) as never);
		const res = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Approved" }),
		});

		expect(res.status).toBe(200);
	});

	it("should reject Director approving before endorsement (no bypass)", async () => {
		setMockUser(MOCK_USERS.director);
		const mock = createMockProposal({ status: "Pending Review" });
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never); // isProjectLeader → not a leader

		const res = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Approved" }),
		});

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error.code).toBe("INVALID_STATE");
	});

	it("should reject Director approval of a pending proposal even with a legacy bypass flag", async () => {
		setMockUser(MOCK_USERS.director);
		const mock = createMockProposal({
			status: "Pending Review",
			bypassedRetChair: true,
		});
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never); // isProjectLeader → not a leader
		const res = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Approved" }),
		});

		expect(res.status).toBe(400);
		expect((await res.json()).error.code).toBe("INVALID_STATE");
	});

	it("should require fresh Chair endorsement when Director returns an Endorsed proposal", async () => {
		setMockUser(MOCK_USERS.director);
		const mock = createMockProposal({ status: "Endorsed" });
		const review = { reviewId: "review-1", reviewedAt: new Date() };
		vi.mocked(db.select)
			.mockReturnValueOnce(mockSelectChain([mock]) as never) // proposal lookup
			.mockReturnValueOnce(mockSelectChain([]) as never) // isProjectLeader → not a leader
			.mockReturnValueOnce(mockSelectChain([]) as never) // latest submission
			.mockReturnValueOnce(mockSelectChain([]) as never) // open revision requests
			.mockReturnValueOnce(mockSelectChain([]) as never) // latest submission in recordRevisionReturn
			.mockReturnValueOnce(mockSelectChain([]) as never) // latest document in recordRevisionReturn
			.mockReturnValueOnce(mockSelectChain([]) as never) // getLeaderUserId
			.mockReturnValueOnce(mockSelectChain([mock]) as never); // proposal title
		vi.mocked(db.insert).mockReturnValue(mockMutationChain([review]) as never);
		vi.mocked(db.update).mockReturnValue(mockMutationChain([mock]) as never);
		const res = await app.request(`/proposals/${PROPOSAL_ID}/review`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ decision: "Returned", comments: "Needs revision" }),
		});

		expect(res.status).toBe(200);
		// Returned proposals must go through Chair endorsement again.
		const updateChain = vi.mocked(db.update).mock.results[0]!.value;
		expect(updateChain.set).toHaveBeenCalledWith(expect.objectContaining({ bypassedRetChair: false, status: "Returned" }));
	});
});

