// ── Server-only session management ──
// This file must NEVER be imported on the client directly.
// Only import via server functions in .functions.ts files.

import { createClient } from "@supabase/supabase-js";
import {
	deleteCookie,
	getCookie,
	setCookie,
} from "@tanstack/react-start/server";
import type { AuthUser } from "./auth";
import { type RoleName, requireRole } from "./permissions";

export interface SessionData {
	purpose?: "app" | "recovery";
	recoveryUserId?: string;
	recoveryVerifiedAt?: number;
	/** Supabase access token (JWT) */
	accessToken?: string;
	/** Supabase refresh token */
	refreshToken?: string;
	/** Application user ID (from our DB, same as Supabase auth.uid) */
	userId?: string;
	/** User email for quick access */
	email?: string;
	/** Cached user profile to avoid an immediate /auth/me roundtrip */
	user?: AuthUser;
	/** When the session was created */
	createdAt?: number;
}

export interface AppSession {
	readonly data: SessionData;
	update: (
		patch: Partial<SessionData> | ((prev: SessionData) => Partial<SessionData>),
	) => Promise<AppSession>;
	clear: () => Promise<AppSession>;
}

const SESSION_COOKIE_NAME = "neust_epms_session";
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days
const SESSION_FORMAT_VERSION = "v1";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const SESSION_AAD = textEncoder.encode(SESSION_COOKIE_NAME);
const SESSION_HKDF_SALT = textEncoder.encode("neust-epms-session-salt-v1");
const SESSION_HKDF_INFO = textEncoder.encode("neust-epms-session-aes-gcm-v1");

function getActiveSessionSecret(): string {
	// Read lazily inside request scope so Cloudflare Workers bindings/secrets
	// populated on process.env are always visible, while still failing fast in
	// production if SESSION_SECRET is missing.
	const sessionSecret = process.env.SESSION_SECRET;

	if (!sessionSecret && process.env.NODE_ENV === "production") {
		throw new Error(
			"SESSION_SECRET environment variable must be set in production",
		);
	}

	return (
		sessionSecret ?? "at-least-32-characters-long-secret-for-dev-only!"
	);
}

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();

function getSessionKey(secret: string): Promise<CryptoKey> {
	let keyPromise = derivedKeyCache.get(secret);
	if (!keyPromise) {
		keyPromise = (async () => {
			const keyMaterial = await crypto.subtle.importKey(
				"raw",
				textEncoder.encode(secret),
				"HKDF",
				false,
				["deriveKey"],
			);
			return crypto.subtle.deriveKey(
				{
					name: "HKDF",
					hash: "SHA-256",
					salt: SESSION_HKDF_SALT,
					info: SESSION_HKDF_INFO,
				},
				keyMaterial,
				{ name: "AES-GCM", length: 256 },
				false,
				["encrypt", "decrypt"],
			);
		})();
		derivedKeyCache.set(secret, keyPromise);
	}
	return keyPromise;
}

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
	const padded = value.replace(/-/g, "+").replace(/_/g, "/");
	const padding = (4 - (padded.length % 4)) % 4;
	const binary = atob(padded + "=".repeat(padding));
	const bytes = new Uint8Array(new ArrayBuffer(binary.length));
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

async function sealSessionData(
	data: SessionData,
	secret: string,
): Promise<string> {
	const key = await getSessionKey(secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const payload = JSON.stringify({
		exp: Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
		data,
	});
	const encrypted = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: SESSION_AAD },
		key,
		textEncoder.encode(payload),
	);
	return `${SESSION_FORMAT_VERSION}.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(encrypted))}`;
}

async function unsealSessionData(
	token: string,
	secret: string,
): Promise<SessionData> {
	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== SESSION_FORMAT_VERSION) {
		return {};
	}
	try {
		const iv = fromBase64Url(parts[1]);
		const ciphertext = fromBase64Url(parts[2]);
		if (iv.byteLength !== 12 || ciphertext.byteLength === 0) {
			return {};
		}
		const key = await getSessionKey(secret);
		const decrypted = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: SESSION_AAD },
			key,
			ciphertext,
		);
		const parsed = JSON.parse(textDecoder.decode(decrypted)) as {
			exp?: unknown;
			data?: unknown;
		};
		if (
			typeof parsed.exp !== "number" ||
			parsed.exp <= Date.now() ||
			!parsed.data ||
			typeof parsed.data !== "object" ||
			Array.isArray(parsed.data)
		) {
			return {};
		}
		return parsed.data as SessionData;
	} catch {
		return {};
	}
}

function getSessionCookieOptions() {
	return {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax" as const,
		path: "/",
		maxAge: SESSION_MAX_AGE_SECONDS,
	};
}

/**
 * Returns the encrypted httpOnly cookie session.
 *
 * - AES-256-GCM authenticated encryption (Web Crypto API, Node & Workers compatible)
 * - httpOnly: true → prevents XSS from reading session
 * - secure: true in production → HTTPS only
 * - sameSite: 'lax' → CSRF protection
 * - 7 day expiry (enforced both in cookie maxAge and inside encrypted payload)
 */
export async function getAppSession(): Promise<AppSession> {
	const secret = getActiveSessionSecret();
	const rawCookie = getCookie(SESSION_COOKIE_NAME);
	let currentData: SessionData = rawCookie
		? await unsealSessionData(rawCookie, secret)
		: {};

	const session: AppSession = {
		get data() {
			return currentData;
		},
		async update(patch) {
			const next = typeof patch === "function" ? patch(currentData) : patch;
			currentData = { ...currentData, ...next };
			const sealed = await sealSessionData(currentData, secret);
			setCookie(SESSION_COOKIE_NAME, sealed, getSessionCookieOptions());
			return session;
		},
		async clear() {
			currentData = {};
			deleteCookie(SESSION_COOKIE_NAME, {
				httpOnly: true,
				secure: process.env.NODE_ENV === "production",
				sameSite: "lax" as const,
				path: "/",
			});
			return session;
		},
	};

	return session;
}

/**
 * Returns a valid access token, refreshing it if expired.
 * Uses JWT expiry check + Supabase refreshSession().
 * Use this in server functions instead of reading session.data.accessToken directly.
 */
interface RefreshResult {
	accessToken: string;
	refreshToken: string;
}

const activeRefreshes = new Map<string, Promise<RefreshResult>>();

export const RECOVERY_SESSION_TTL_MS = 10 * 60 * 1000;

export function isRecoverySession(data: SessionData): boolean {
	return (
		data.purpose === "recovery" &&
		!!data.recoveryUserId &&
		!!data.accessToken &&
		!!data.refreshToken &&
		typeof data.recoveryVerifiedAt === "number" &&
		data.recoveryVerifiedAt <= Date.now() &&
		Date.now() - data.recoveryVerifiedAt < RECOVERY_SESSION_TTL_MS &&
		!data.user &&
		!data.userId
	);
}

export class SessionExpiredError extends Error {}

export async function getValidAccessToken(
	forceRefresh = false,
): Promise<string> {
	const session = await getAppSession();
	if (session.data.purpose === "recovery") {
		throw new Error("Password recovery cannot authorize application requests.");
	}
	const { accessToken, refreshToken } = session.data;

	if (!refreshToken) {
		await session.clear();
		throw new SessionExpiredError("Session expired. Please log in again.");
	}

	// Check if token is still valid (with 60s buffer)
	if (accessToken && !forceRefresh) {
		try {
			const { exp } = JSON.parse(atob(accessToken.split(".")[1]));
			if (exp * 1000 > Date.now() + 60_000) {
				return accessToken;
			}
		} catch {
			// Malformed token — refresh
		}
	}

	// Token expired or missing — refresh
	let refreshPromise = activeRefreshes.get(refreshToken);
	if (!refreshPromise) {
		refreshPromise = (async () => {
			try {
				const supabase = createClient(
					process.env.SUPABASE_URL ?? "",
					process.env.SUPABASE_ANON_KEY ?? "",
					{
						auth: {
							persistSession: false,
							autoRefreshToken: false,
							detectSessionInUrl: false,
						},
					},
				);
				const { data, error } = await supabase.auth.refreshSession({
					refresh_token: refreshToken,
				});

				if (error) {
					if (
						error.status &&
						error.status >= 400 &&
						error.status < 500 &&
						error.status !== 429
					) {
						throw new SessionExpiredError(
							"Session expired. Please log in again.",
						);
					}
					throw new Error(
						"Authentication is temporarily unavailable. Please try again.",
					);
				}
				if (!data.session)
					throw new SessionExpiredError(
						"Session expired. Please log in again.",
					);

				return {
					accessToken: data.session.access_token,
					refreshToken: data.session.refresh_token,
				};
			} finally {
				activeRefreshes.delete(refreshToken);
			}
		})();
		activeRefreshes.set(refreshToken, refreshPromise);
	}

	try {
		const result = await refreshPromise;
		await session.update({
			accessToken: result.accessToken,
			refreshToken: result.refreshToken,
		});
		return result.accessToken;
	} catch (err) {
		if (err instanceof SessionExpiredError) await session.clear();
		throw err;
	}
}

/**
 * Verifies the logged-in user exists, is active, and possesses at least one of the specified roles.
 * Throws an Error if authorization fails.
 */
export async function authorizeSessionUser(
	...roles: RoleName[]
): Promise<AuthUser> {
	const session = await getAppSession();
	if (session.data.purpose === "recovery") {
		throw new Error("Password recovery cannot authorize application requests.");
	}
	const user = session.data.user;

	if (!user) {
		throw new Error("Unauthorized. Please log in.");
	}

	if (!user.isActive) {
		await session.clear();
		throw new Error(
			"Your account has been deactivated. Contact an administrator.",
		);
	}

	if (requireRole(user, ...roles)) {
		throw new Error("Forbidden. Insufficient permissions.");
	}

	return user;
}
