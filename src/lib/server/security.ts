/**
 * Shared server-side security helpers.
 */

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
	if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
		return true;
	}
	if (host.endsWith('.local')) return true;
	if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) return true;

	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4) {
		const a = Number(ipv4[1]);
		const b = Number(ipv4[2]);
		const c = Number(ipv4[3]);
		const d = Number(ipv4[4]);
		if (a > 255 || b > 255 || c > 255 || d > 255) return true;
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

	if (host.includes(':')) {
		return (
			host === '::1' ||
			host === '::' ||
			/^0(:0)*(:1)?$/.test(host) ||
			host.startsWith('fc') ||
			host.startsWith('fd') ||
			host.startsWith('fe8') ||
			host.startsWith('fe9') ||
			host.startsWith('fea') ||
			host.startsWith('feb') ||
			host.startsWith('::ffff:') ||
			host.startsWith('0:0:0:0:0:ffff:')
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
