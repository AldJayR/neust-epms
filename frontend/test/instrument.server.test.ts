import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM instrumentation module
import { scrubSentryEvent } from "../instrument.server.mjs";

describe("scrubSentryEvent", () => {
	it("strips request headers, cookies, data, query strings, and user PII", () => {
		const event = {
			request: {
				headers: { cookie: "session=secret", authorization: "Bearer jwt" },
				cookies: { session: "secret" },
				data: { password: "secret" },
				query_string: "token=abc123&email=user@neust.edu.ph",
				url: "https://epms.neust.edu.ph/reset-password?token=abc123&email=user@neust.edu.ph",
			},
			user: {
				id: "user-123",
				email: "user@neust.edu.ph",
				username: "jdoe",
				ip_address: "203.0.113.10",
			},
			breadcrumbs: [
				{
					data: {
						url: "/forgot-password/otp?email=user@neust.edu.ph&code=123456",
						from: "/reset-password?token=secret-token",
					},
				},
			],
		};

		const scrubbed = scrubSentryEvent(event);

		expect(scrubbed.request?.headers).toBeUndefined();
		expect(scrubbed.request?.cookies).toBeUndefined();
		expect(scrubbed.request?.data).toBeUndefined();
		expect(scrubbed.request?.query_string).toBeUndefined();
		expect(scrubbed.request?.url).toBe(
			"https://epms.neust.edu.ph/reset-password?token=%5BREDACTED%5D&email=%5BREDACTED%5D",
		);
		expect(scrubbed.user).toEqual({ id: "user-123" });
		expect(scrubbed.breadcrumbs?.[0]?.data?.url).toBe(
			"/forgot-password/otp?email=%5BREDACTED%5D&code=%5BREDACTED%5D",
		);
		expect(scrubbed.breadcrumbs?.[0]?.data?.from).toBe(
			"/reset-password?token=%5BREDACTED%5D",
		);
	});
});
