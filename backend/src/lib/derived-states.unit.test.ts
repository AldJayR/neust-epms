import { describe, expect, it } from "vitest";
import { deriveProjectState, deriveProposalState } from "./derived-states.js";
import { PROJECT_STATUS, PROPOSAL_STATUS, type AuthUser } from "./types.js";

const user: AuthUser = {
	userId: "user-1",
	email: "user@neust.edu.ph",
	roleId: 4,
	roleName: "Faculty",
	campusId: 1,
	campusName: "Main",
	isMainCampus: true,
	departmentId: 1,
	departmentName: "Department",
	firstName: "Test",
	middleName: null,
	lastName: "User",
	nameSuffix: null,
	academicRank: null,
	avatarUrl: null,
	isActive: true,
	hasCompletedOnboarding: true,
};

describe("deriveProposalState", () => {
	it("routes legacy bypassed pending proposals to Chair endorsement", () => {
		const result = deriveProposalState(
			{
				status: PROPOSAL_STATUS.PENDING_REVIEW,
				bypassedRetChair: true,
			},
			user,
			{ isDirector: true },
		);

		expect(result).toMatchObject({ state: "WAIT", owner: "RET Chair" });
		expect(deriveProposalState(
			{ status: PROPOSAL_STATUS.PENDING_REVIEW, bypassedRetChair: true },
			user,
			{ isRtChair: true },
		)).toMatchObject({ state: "ACT", owner: "You" });
	});

	it("falls back safely for a rejected proposal", () => {
		const result = deriveProposalState(
			{ status: PROPOSAL_STATUS.REJECTED, bypassedRetChair: false },
			user,
		);

		expect(result).toMatchObject({ state: "WATCH", nextTransition: "No further action" });
	});

	it("directs Director to upload institutional approval scan when proposal is Approved", () => {
		const result = deriveProposalState(
			{ status: PROPOSAL_STATUS.APPROVED, bypassedRetChair: false },
			user,
			{ isDirector: true },
		);

		expect(result).toMatchObject({
			state: "ACT",
			owner: "You",
			nextTransition: "Upload signed documents",
		});
	});

	it("indicates activation readiness when proposal is Institutionally Approved", () => {
		const result = deriveProposalState(
			{ status: PROPOSAL_STATUS.INSTITUTIONALLY_APPROVED, bypassedRetChair: false },
			user,
			{ isDirector: true },
		);

		expect(result).toMatchObject({
			state: "WATCH",
			owner: "System",
			nextTransition: "Project activation",
		});
	});
});

describe("deriveProjectState", () => {
	it("reports every activation blocker", () => {
		const result = deriveProjectState(
			{
				projectStatus: PROJECT_STATUS.APPROVED,
				hasInstitutionalScans: false,
				hasSubmittedSpecialOrder: false,
			},
			user,
		);

		expect(result).toMatchObject({ state: "WAIT", owner: "Director/Admin" });
		expect(result.reason).toContain("Institutional approval");
		expect(result.reason).toContain("Combined Special Order");
	});

	it("assigns pending completion action to the project leader", () => {
		const result = deriveProjectState(
			{
				projectStatus: PROJECT_STATUS.PENDING_COMPLETION,
				leaderId: user.userId,
			},
			user,
		);

		expect(result).toMatchObject({ state: "ACT", owner: "You" });
	});
});
