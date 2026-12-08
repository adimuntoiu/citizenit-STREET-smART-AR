/**
 * Shared server-side security helpers.
 */
import { isIP } from 'node:net';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidUuid(id: unknown): id is string {
	return typeof id === 'string' && UUID_RE.test(id);
}

/** True only when Supabase is not configured (local demo mode). Demo cookies are never trusted otherwise. */
export function isDemoModeAllowed(): boolean {
	const url = process.env.PUBLIC_SUPABASE_URL;
	return !url || url.includes('placeholder');
}

/** Returns true when the hostname is a loopback / private / link-local / metadata address. */
export function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) return true;
	if (host.endsWith('.local')) return true;
	const ipVersion = isIP(host);
	if (ipVersion === 4) {
		const [a, b] = host.split('.').map(Number);
		return (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127)
		);
	}
	if (ipVersion === 6) {
		return (
			host === '::1' ||
			host === '::' ||
			host.startsWith('fc') ||
			host.startsWith('fd') ||
			host.startsWith('fe80') ||
			host.startsWith('::ffff:')
		);
	}
	return false;
}

/** Validates a user-supplied remote URL: https only, no credentials, no private/internal hosts. */
export function isSafeRemoteUrl(raw: string): boolean {
	try {
		const u = new URL(raw);
		if (u.protocol !== 'https:') return false;
		if (u.username || u.password) return false;
		return !isPrivateHost(u.hostname);
	} catch {
		return false;
	}
}

/** Reduces a client-supplied storage path to safe segments `[A-Za-z0-9._-]`. */
export function sanitizeStoragePath(raw: string): string | null {
	const segments = raw.split('/').filter(Boolean);
	if (segments.length === 0 || segments.length > 4) return null;
	const out: string[] = [];
	for (const seg of segments) {
		if (seg === '.' || seg === '..' || !/^[A-Za-z0-9._-]{1,128}$/.test(seg)) return null;
		out.push(seg);
	}
	return out.join('/');
}
