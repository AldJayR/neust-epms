import { describe, it, expect, vi, beforeEach } from "vitest";
import { db } from "@/db/client.js";
import { supabase } from "@/lib/supabase.js";
import {
	setMockUser,
	MOCK_USERS,
	createMockProject,
	mockSelectChain,
	mockMutationChain,
} from "../../../test/helpers.js";
import app from "./reports.routes.js";
import { installApiErrorHandler } from "@/lib/errors.js";

installApiErrorHandler(app);

beforeEach(() => {
	vi.mocked(db.select).mockReset();
	vi.mocked(db.insert).mockReset();
	vi.mocked(db.update).mockReset();
	vi.mocked(db.transaction).mockReset();
	setMockUser(MOCK_USERS.faculty);
});

describe("GET /reports", () => {
	it("does not expose post-closure trainee corrections", async () => {
		setMockUser(MOCK_USERS.director);
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never);
		const response = await app.request(
			"/reports/11111111-1111-4111-8111-111111111111/trainee-count",
			{
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ traineeCount: 10, reason: "Not needed" }),
			},
		);
		expect(response.status).toBe(404);
		expect(db.transaction).not.toHaveBeenCalled();
	});

	it("should return a list of reports", async () => {
		const mock = {
			reportId: "aaa",
			projectId: "bbb",
			submittedById: "ccc",
			reportType: "Monthly",
			storagePath: null,
			remarks: null,
			submittedAt: new Date(),
			archivedAt: null,
		};
		vi.mocked(db.select).mockReturnValue(mockSelectChain([mock]) as never);
		const res = await app.request("/reports");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.items).toHaveLength(1);
		expect(body.items[0].reportType).toBe("Monthly");
	});

	it("should reject an empty search query", async () => {
		const res = await app.request("/reports?search=");

		expect(res.status).toBe(400);
	});
});

describe("GET /reports/stats", () => {
	it("should return report counts", async () => {
		vi.mocked(db.select).mockReturnValueOnce(
			mockSelectChain([{ total: 4, progress: 4, terminal: 4 }]) as never,
		);

		const res = await app.request("/reports/stats");

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ total: 4, progress: 4, terminal: 4 });
	});
});

describe("POST /reports", () => {
	it("should create a report for an overdue project and leave its submit time empty until upload", async () => {
		const project = createMockProject();
		const milestoneId = "11111111-1111-4111-8111-111111111111";
		const report = {
			reportId: "aaa",
			projectId: project.projectId,
			milestoneId,
			submittedById: MOCK_USERS.faculty.userId,
			reportType: "Progress",
			storagePath: null,
			remarks: "Good progress",
			submittedAt: null,
			archivedAt: null,
		};
		const enriched = {
			reportId: "aaa",
			projectId: project.projectId,
			milestoneId,
			projectTitle: "Test Project",
			leaderFirstName: "John",
			leaderLastName: "Doe",
			leaderAcademicRank: "Professor",
			leaderAvatarUrl: null,
			departmentName: "CS",
			reportType: "Progress",
			submittedAt: null,
			storagePath: null,
			remarks: "Good progress",
			archivedAt: null,
		};
		vi.mocked(db.select)
			.mockReturnValueOnce(
				mockSelectChain([
					{
						milestoneId,
						projectId: project.projectId,
						reportType: "Progress",
						dueAt: new Date("2026-02-01T00:00:00.000Z"),
						projectStatus: "Overdue",
						proposalId: project.proposalId,
					},
				]) as never,
			)
			.mockReturnValueOnce(
				mockSelectChain([{ projectRole: "Project Leader" }]) as never,
			)
			.mockReturnValueOnce(mockSelectChain([]) as never)
			.mockReturnValueOnce(mockSelectChain([]) as never)
			.mockReturnValueOnce(mockSelectChain([enriched]) as never);
		const txSelect = vi
			.fn()
			.mockReturnValueOnce(mockSelectChain([{ status: "Overdue" }]))
			.mockReturnValueOnce(
				mockSelectChain([{ projectRole: "Project Leader" }]),
			);
		vi.mocked(db.transaction).mockImplementation(
			(callback) =>
				callback({
					insert: vi.fn(() => mockMutationChain([report])),
					select: txSelect,
					update: vi.fn(() => mockMutationChain([])),
				}) as never,
		);

		const res = await app.request("/reports", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				milestoneId,
				reportType: "Progress",
				remarks: "Good progress",
			}),
		});
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({
			project: "Test Project",
			reportType: "Progress",
			submitted: null,
		});
	});

	it("sets the submitted timestamp when the report document is uploaded", async () => {
		const project = createMockProject();
		const reportId = "33333333-3333-4333-8333-333333333333";
		const currentReport = {
			reportId,
			submittedById: MOCK_USERS.faculty.userId,
			storagePath: null,
			projectStatus: "Ongoing",
			proposalId: project.proposalId,
			reportType: "Progress",
		};
		const reportUpdate = mockMutationChain([
			{ reportId, storagePath: "reports/project/report.pdf" },
		]);
		let savedValues: unknown;
		reportUpdate.set = vi.fn((values: unknown) => {
			savedValues = values;
			return reportUpdate;
		});
		const milestoneUpdate = mockMutationChain([]);
		const selectResults = [
			[{ id: project.projectId }],
			[currentReport],
			[{ projectRole: "Project Leader" }],
			[{ completedAt: null }],
			[{ reportType: "Progress" }],
			[{ reportType: "Progress" }],
			[{ projectStatus: "Ongoing" }],
		];
		const tx = {
			select: vi.fn(() => mockSelectChain(selectResults.shift() ?? [])),
			update: vi
				.fn()
				.mockReturnValueOnce(reportUpdate)
				.mockReturnValueOnce(milestoneUpdate),
		};
		vi.mocked(db.select)
			.mockReturnValueOnce(
				mockSelectChain([
					{
						reportId,
						projectId: project.projectId,
						proposalId: project.proposalId,
						milestoneId: "44444444-4444-4444-8444-444444444444",
						submittedById: MOCK_USERS.faculty.userId,
						storagePath: null,
						reportType: "Progress",
						proposalTitle: "Test Project",
					},
				]) as never,
			)
			.mockReturnValueOnce(
				mockSelectChain([{ projectRole: "Project Leader" }]) as never,
			)
			.mockReturnValueOnce(mockSelectChain([]) as never);
		vi.mocked(db.transaction).mockImplementation(
			((callback: (executor: typeof tx) => Promise<unknown>) =>
				callback(tx)) as never,
		);

		const formData = new FormData();
		formData.append(
			"file",
			new File(["%PDF-1.4"], "report.pdf", {
				type: "application/pdf",
			}),
		);
		const response = await app.request(`/reports/${reportId}/document`, {
			method: "POST",
			body: formData,
		});

		expect(response.status).toBe(201);
		expect(savedValues).toMatchObject({ submittedAt: expect.any(Date) });
	});

	it("should reject report if previous milestone is incomplete", async () => {
		const project = createMockProject();
		const milestoneId = "22222222-2222-4222-8222-222222222222";
		vi.mocked(db.select)
			.mockReturnValueOnce(
				mockSelectChain([
					{
						milestoneId,
						projectId: project.projectId,
						reportType: "Progress",
						dueAt: new Date("2026-03-01T00:00:00.000Z"),
						projectStatus: "Ongoing",
						proposalId: project.proposalId,
					},
				]) as never,
			)
			.mockReturnValueOnce(
				mockSelectChain([{ projectRole: "Project Leader" }]) as never,
			)
			.mockReturnValueOnce(
				mockSelectChain([
					{ milestoneId: "11111111-1111-4111-8111-111111111111" },
				]) as never,
			);

		const res = await app.request("/reports", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				milestoneId,
				reportType: "Progress",
			}),
		});

		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error.code).toBe("PREVIOUS_MILESTONES_INCOMPLETE");
	});

	it("should reject report for non-existent project", async () => {
		vi.mocked(db.select).mockReturnValue(mockSelectChain([]) as never);
		const res = await app.request("/reports", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				milestoneId: "ffffffff-0000-4000-8000-ffffffffffff",
				reportType: "Progress",
			}),
		});
		expect(res.status).toBe(404);
	});

	it("should reject a non-member with NOT_MEMBER", async () => {
		const project = createMockProject();
		const milestoneId = "11111111-1111-4111-8111-111111111111";
		vi.mocked(db.select)
			.mockReturnValueOnce(
				mockSelectChain([
					{
						milestoneId,
						projectId: project.projectId,
						reportType: "Progress",
						projectStatus: "Ongoing",
						proposalId: project.proposalId,
					},
				]) as never,
			)
			.mockReturnValueOnce(mockSelectChain([]) as never);

		const res = await app.request("/reports", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				milestoneId,
				reportType: "Progress",
			}),
		});

		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({
			error: { code: "NOT_MEMBER" },
		});
	});
});

describe("GET /reports/:id/url", () => {
	it("returns a signed URL for an authorized report", async () => {
		setMockUser(MOCK_USERS.director);
		const reportId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		vi.mocked(db.select).mockReturnValue(
			mockSelectChain([
				{
					reportId,
					storagePath: "reports/project/report.pdf",
				},
			]) as never,
		);

		const res = await app.request(`/reports/${reportId}/url`);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({
			url: "https://test.supabase.co/signed-url",
		});
		const bucket = vi.mocked(supabase.storage.from).mock.results.at(-1)?.value;
		expect(bucket.createSignedUrl).toHaveBeenCalledWith(
			"reports/project/report.pdf",
			3600,
		);
	});
});
