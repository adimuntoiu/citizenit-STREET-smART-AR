export interface RateLimitResult {
	allowed: boolean;
	remaining: number;
	retryAfterSeconds: number;
}

/**
 * In-memory sliding-window rate limiter keyed by client identifier (e.g. IP).
 */
export class SlidingWindowRateLimiter {
	private readonly hits = new Map<string, number[]>();

	constructor(
		private readonly maxRequests: number,
		private readonly windowMs: number = 60_000
	) {}

	check(key: string, nowMs: number = Date.now()): RateLimitResult {
		const cutoff = nowMs - this.windowMs;
		const existing = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);

		if (existing.length >= this.maxRequests) {
			const retryAfterSeconds = Math.max(
				1,
				Math.ceil((existing[0] + this.windowMs - nowMs) / 1000)
			);
			this.hits.set(key, existing);
			return { allowed: false, remaining: 0, retryAfterSeconds };
		}

		existing.push(nowMs);
		this.hits.set(key, existing);
		return {
			allowed: true,
			remaining: Math.max(0, this.maxRequests - existing.length),
			retryAfterSeconds: 0
		};
	}

	reset(): void {
		this.hits.clear();
	}
}

export function getClientIp(request: Request, fallback: string = 'unknown'): string {
	const xff = request.headers.get('x-forwarded-for');
	if (xff) {
		const first = xff.split(',')[0]?.trim();
		if (first) return first;
	}
	return request.headers.get('x-real-ip')?.trim() || fallback;
}
