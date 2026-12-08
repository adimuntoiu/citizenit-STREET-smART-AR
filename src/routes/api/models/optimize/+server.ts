/**
 * POST /api/models/optimize
 *
 * Rate-limited proxy that validates an uploaded .glb model (extension, size, glTF 2.0 header)
 * and forwards it to the sandboxed Python/Node optimizer on the FastAPI backend.
 */
import { json } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { validateGlbFile, MAX_MODEL_SIZE_MB } from '#lib/utils/imageProcessing';
import { SlidingWindowRateLimiter, getClientIp } from '#lib/server/rateLimit';

const OPTIMIZE_LIMIT_PER_MIN = parseInt(process.env.OPTIMIZE_RATE_LIMIT_PER_MIN || '10', 10);
const optimizeLimiter = new SlidingWindowRateLimiter(OPTIMIZE_LIMIT_PER_MIN, 60_000);

export async function POST({ request, fetch }: RequestEvent) {
	const ip = getClientIp(request);
	const rl = optimizeLimiter.check(ip);
	if (!rl.allowed) {
		return json(
			{ ok: false, error: 'Rate limit exceeded for model optimization.' },
			{ status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
		);
	}

	let formData: FormData;
	try {
		formData = await request.formData();
	} catch {
		return json({ ok: false, error: 'Invalid multipart upload payload.' }, { status: 400 });
	}

	const file = formData.get('file');
	if (!(file instanceof File)) {
		return json({ ok: false, error: 'A .glb file field is required.' }, { status: 400 });
	}

	const maxMb = parseInt(process.env.MODEL_MAX_UPLOAD_MB || String(MAX_MODEL_SIZE_MB), 10);
	const validation = await validateGlbFile(file, maxMb);
	if (!validation.valid) {
		return json({ ok: false, error: validation.error }, { status: 400 });
	}

	const backendUrl = (process.env.BACKEND_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
	const forwardForm = new FormData();
	forwardForm.append('file', file, file.name);
	const ownerId = formData.get('owner_id');
	const artworkId = formData.get('artwork_id');
	if (typeof ownerId === 'string' && ownerId) forwardForm.append('owner_id', ownerId);
	if (typeof artworkId === 'string' && artworkId) forwardForm.append('artwork_id', artworkId);

	try {
		const res = await fetch(`${backendUrl}/api/models/optimize`, {
			method: 'POST',
			body: forwardForm,
			headers: { 'x-forwarded-for': ip }
		});
		const payload = await res.json();
		return json(payload, { status: res.status });
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err);
		return json(
			{ ok: false, error: `Model optimizer service unreachable: ${msg}` },
			{ status: 502 }
		);
	}
}
