/**
 * POST /api/gallery/upload
 *
 * Secure server-side file uploader for Supabase storage buckets
 * ('artwork-images', 'models', 'targets').
 */
import { json } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { createClient } from '@supabase/supabase-js';
import {
	MAX_IMAGE_SIZE_MB,
	MAX_MODEL_SIZE_MB,
	validateGlbHeader
} from '#lib/utils/imageProcessing';
import { SlidingWindowRateLimiter, getClientIp } from '#lib/server/rateLimit';
import { isDemoModeAllowed, isValidUuid, sanitizeStoragePath } from '#lib/server/security';

const ALLOWED_BUCKETS = new Set(['artwork-images', 'models', 'targets']);
const MAX_TARGET_SIZE_MB = 20;
const UPLOAD_LIMIT_PER_MIN = parseInt(process.env.UPLOAD_RATE_LIMIT_PER_MIN || '20', 10);
const uploadLimiter = new SlidingWindowRateLimiter(UPLOAD_LIMIT_PER_MIN, 60_000);

function getAdminClient() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const serviceKey =
		process.env.SUPABASE_SERVICE_ROLE_KEY ||
		process.env.SUPABASE_SERVICE_KEY ||
		process.env.SUPABASE_SECKEY;
	if (!url || !serviceKey) {
		return null;
	}
	return createClient(url, serviceKey);
}

export async function POST({ request, locals }: RequestEvent) {
	try {
		const { user } = await locals.safeGetSession();
		if (!user) {
			return json({ ok: false, error: 'Authentication required.' }, { status: 401 });
		}
		const ownerPrefix = isValidUuid(user.id) ? user.id : isDemoModeAllowed() ? 'demo' : null;
		if (!ownerPrefix) {
			return json({ ok: false, error: 'Invalid user identity.' }, { status: 403 });
		}

		const ip = getClientIp(request);
		const rl = uploadLimiter.check(ip);
		if (!rl.allowed) {
			return json(
				{ ok: false, error: 'Too many upload requests. Please wait and retry.' },
				{ status: 429, headers: { 'Retry-After': String(rl.retryAfterSeconds) } }
			);
		}

		const formData = await request.formData();
		const file = formData.get('file');
		const bucket = (formData.get('bucket') as string) || 'artwork-images';
		const rawFilePath = (formData.get('filePath') as string) || `upload_${Date.now()}`;

		if (!ALLOWED_BUCKETS.has(bucket)) {
			return json({ ok: false, error: `Invalid storage bucket "${bucket}".` }, { status: 400 });
		}

		const cleanPath = sanitizeStoragePath(rawFilePath);
		if (!cleanPath) {
			return json({ ok: false, error: 'Invalid upload file path.' }, { status: 400 });
		}

		if (!(file instanceof Blob)) {
			return json({ ok: false, error: 'Invalid file payload.' }, { status: 400 });
		}

		if (file.size === 0) {
			return json({ ok: false, error: 'Uploaded file is empty.' }, { status: 400 });
		}

		const arrayBuf = await file.arrayBuffer();
		const uint8 = new Uint8Array(arrayBuf);
		const digestBuf = await crypto.subtle.digest('SHA-256', uint8);
		const contentHash = Array.from(new Uint8Array(digestBuf), (b) =>
			b.toString(16).padStart(2, '0')
		).join('');
		// Every object is namespaced under the caller's own id so uploads (upsert) can never
		// overwrite another user's files.
		const leafName = cleanPath.split('/').pop() as string;
		let filePath = `${ownerPrefix}/${leafName}`;

		if (bucket === 'models') {
			if (!rawFilePath.toLowerCase().endsWith('.glb')) {
				return json(
					{ ok: false, error: 'Only binary glTF (.glb) files are allowed in models.' },
					{ status: 400 }
				);
			}
			if (uint8.byteLength > MAX_MODEL_SIZE_MB * 1024 * 1024) {
				return json(
					{ ok: false, error: `3D model exceeds maximum limit of ${MAX_MODEL_SIZE_MB} MB.` },
					{ status: 400 }
				);
			}
			const headerCheck = validateGlbHeader(uint8, uint8.byteLength);
			if (!headerCheck.valid) {
				return json({ ok: false, error: headerCheck.error }, { status: 400 });
			}
			// Content-hashed object name for immutable CDN caching
			filePath = `${ownerPrefix}/${contentHash.slice(0, 16)}.glb`;
		} else if (bucket === 'artwork-images') {
			if (!/\.(jpe?g|png|webp)$/i.test(leafName)) {
				return json(
					{ ok: false, error: 'Only JPEG, PNG or WebP images are allowed.' },
					{ status: 400 }
				);
			}
			if (uint8.byteLength > MAX_IMAGE_SIZE_MB * 1024 * 1024) {
				return json(
					{ ok: false, error: `Image exceeds maximum limit of ${MAX_IMAGE_SIZE_MB} MB.` },
					{ status: 400 }
				);
			}
		} else if (bucket === 'targets') {
			if (!rawFilePath.toLowerCase().endsWith('.mind')) {
				return json(
					{ ok: false, error: 'Only .mind files are allowed in targets.' },
					{ status: 400 }
				);
			}
			if (uint8.byteLength > MAX_TARGET_SIZE_MB * 1024 * 1024) {
				return json(
					{ ok: false, error: `Target file exceeds maximum limit of ${MAX_TARGET_SIZE_MB} MB.` },
					{ status: 400 }
				);
			}
		}

		const supabase = getAdminClient();
		if (!supabase) {
			return json(
				{ ok: false, error: 'Storage service is not configured on the server.' },
				{ status: 503 }
			);
		}

		// Content type is derived server-side, never trusted from the client (prevents stored XSS via SVG/HTML)
		const imgExt = leafName.split('.').pop()?.toLowerCase();
		const contentType =
			bucket === 'models'
				? 'model/gltf-binary'
				: bucket === 'targets'
					? 'application/octet-stream'
					: imgExt === 'png'
						? 'image/png'
						: imgExt === 'webp'
							? 'image/webp'
							: 'image/jpeg';

		const { data, error: uploadErr } = await supabase.storage
			.from(bucket)
			.upload(filePath, uint8, {
				contentType,
				cacheControl: bucket === 'models' ? '31536000' : '3600',
				upsert: true
			});

		if (uploadErr) {
			console.error('[gallery/upload] Storage upload error:', uploadErr);
			return json({ ok: false, error: 'Upload failed.' }, { status: 500 });
		}

		const { data: pubData } = supabase.storage.from(bucket).getPublicUrl(data.path);
		return json({
			ok: true,
			path: data.path,
			publicUrl: pubData.publicUrl,
			contentHash,
			bytes: uint8.byteLength
		});
	} catch (err: unknown) {
		console.error('[gallery/upload] Error:', err);
		return json({ ok: false, error: 'Internal server error.' }, { status: 500 });
	}
}
