import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
	const cookies = new Map<string, string>();
	return {
		cookies,
		getCookie: vi.fn((name: string) => cookies.get(name)),
		setCookie: vi.fn((name: string, value: string) => {
			cookies.set(name, value);
		}),
		deleteCookie: vi.fn((name: string) => {
			cookies.delete(name);
		}),
		refresh: vi.fn(),
	};
});
vi.mock("@tanstack/react-start/server", () => ({
	getCookie: mocks.getCookie,
	setCookie: mocks.setCookie,
	deleteCookie: mocks.deleteCookie,
}));
vi.mock("@supabase/supabase-js", () => ({
	createClient: vi.fn(() => ({ auth: { refreshSession: mocks.refresh } })),
}));

import {
	authorizeSessionUser,
	getAppSession,
	getValidAccessToken,
	isRecoverySession,
	RECOVERY_SESSION_TTL_MS,
	SessionExpiredError,
} from "./session.server";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.cookies.clear();
});

describe("encrypted cookie session management", () => {
	it("round-trips encrypted session data through httpOnly cookies", async () => {
		const session = await getAppSession();
		await session.update({
			purpose: "app",
			userId: "user-1",
			email: "faculty@neust.edu.ph",
		});

		expect(mocks.setCookie).toHaveBeenCalledWith(
			"neust_epms_session",
			expect.stringMatching(/^v1\./),
			expect.objectContaining({
				httpOnly: true,
				sameSite: "lax",
				path: "/",
			}),
		);

		const reloaded = await getAppSession();
		expect(reloaded.data).toEqual({
			purpose: "app",
			userId: "user-1",
			email: "faculty@neust.edu.ph",
		});
	});

	it("rejects tampered cookie payloads cleanly", async () => {
		const session = await getAppSession();
		await session.update({ purpose: "app", userId: "user-1" });
		const sealed = mocks.cookies.get("neust_epms_session") ?? "";
		mocks.cookies.set("neust_epms_session", `${sealed.slice(0, -4)}AAAA`);

		const reloaded = await getAppSession();
		expect(reloaded.data).toEqual({});
	});

	it("clears previous keys when clear() is followed by update()", async () => {
		const session = await getAppSession();
		await session.update({ purpose: "recovery", recoveryUserId: "user-1" });
		await session.clear();
		expect(mocks.deleteCookie).toHaveBeenCalledOnce();
		await session.update({ purpose: "app", userId: "user-2" });

		const reloaded = await getAppSession();
		expect(reloaded.data).toEqual({ purpose: "app", userId: "user-2" });
	});
});

describe("session purpose and refresh boundaries", () => {
	it("requires a fresh recovery identity without an application profile", () => {
		const recovery = {
			purpose: "recovery" as const,
			recoveryUserId: "user-1",
			recoveryVerifiedAt: Date.now(),
			accessToken: "access",
			refreshToken: "refresh",
		};
		expect(isRecoverySession(recovery)).toBe(true);
		expect(isRecoverySession({ ...recovery, purpose: "app" })).toBe(false);
		expect(isRecoverySession({ ...recovery, userId: "other-user" })).toBe(
			false,
		);
		expect(
			isRecoverySession({
				...recovery,
				recoveryVerifiedAt: Date.now() - RECOVERY_SESSION_TTL_MS - 1,
			}),
		).toBe(false);
	});
	it("cannot authorize application calls using a recovery session", async () => {
		const session = await getAppSession();
		await session.update({
			purpose: "recovery",
			accessToken: "access",
			refreshToken: "refresh",
		});
		await expect(getValidAccessToken()).rejects.toThrow("Password recovery");
		await expect(authorizeSessionUser("Faculty")).rejects.toThrow(
			"Password recovery",
		);
		expect(mocks.refresh).not.toHaveBeenCalled();
	});
	it("preserves a session when the auth provider is temporarily unavailable", async () => {
		const session = await getAppSession();
		await session.update({ purpose: "app", refreshToken: "refresh" });
		mocks.refresh.mockResolvedValue({
			data: { session: null },
			error: { status: 503 },
		});
		await expect(getValidAccessToken()).rejects.toThrow(
			"temporarily unavailable",
		);
		expect(mocks.deleteCookie).not.toHaveBeenCalled();
	});
	it("clears a session when its refresh credential is invalid", async () => {
		const session = await getAppSession();
		await session.update({ purpose: "app", refreshToken: "refresh" });
		mocks.refresh.mockResolvedValue({
			data: { session: null },
			error: { status: 400 },
		});
		await expect(getValidAccessToken()).rejects.toBeInstanceOf(
			SessionExpiredError,
		);
		expect(mocks.deleteCookie).toHaveBeenCalledOnce();
	});
});
