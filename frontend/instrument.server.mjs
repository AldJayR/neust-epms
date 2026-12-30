import * as Sentry from "@sentry/tanstackstart-react";

const sentryDsn =
	import.meta.env?.VITE_SENTRY_DSN ?? process.env.VITE_SENTRY_DSN;
const environment =
	import.meta.env?.MODE ?? process.env.NODE_ENV ?? "development";

const SENSITIVE_QUERY_PARAMS = ["token", "email", "code", "password"];

function scrubUrl(value) {
	if (typeof value !== "string") return value;
	try {
		const parsed = new URL(value, "http://localhost");
		for (const key of SENSITIVE_QUERY_PARAMS) {
			if (parsed.searchParams.has(key)) {
				parsed.searchParams.set(key, "[REDACTED]");
			}
		}
		return value.startsWith("/")
			? `${parsed.pathname}${parsed.search}${parsed.hash}`
			: parsed.toString();
	} catch {
		return value;
	}
}

export function scrubSentryEvent(event) {
	if (event.request) {
		delete event.request.headers;
		delete event.request.data;
		delete event.request.cookies;
		delete event.request.query_string;
		if (event.request.url) {
			event.request.url = scrubUrl(event.request.url);
		}
	}
	if (event.user) {
		delete event.user.email;
		delete event.user.username;
		delete event.user.ip_address;
	}
	if (Array.isArray(event.breadcrumbs)) {
		for (const crumb of event.breadcrumbs) {
			if (crumb?.data && typeof crumb.data === "object") {
				for (const field of ["url", "from", "to"]) {
					if (typeof crumb.data[field] === "string") {
						crumb.data[field] = scrubUrl(crumb.data[field]);
					}
				}
			}
		}
	}
	return event;
}

if (!sentryDsn) {
	console.warn("VITE_SENTRY_DSN is not defined. Sentry is not running.");
} else {
	Sentry.init({
		dsn: sentryDsn,
		environment,
		sendDefaultPii: false,
		tracesSampleRate: environment === "production" ? 0.2 : 1.0,
		replaysSessionSampleRate: 0,
		replaysOnErrorSampleRate: 0,
		beforeSend(event) {
			return scrubSentryEvent(event);
		},
	});
}
