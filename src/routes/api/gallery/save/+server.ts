/**
 * POST /api/gallery/save
 *
 * Saves a gallery and its artworks into Supabase tables `galleries` and `artworks`.
 * Uses the service role key to ensure rows are inserted into the database even if
 * client-side RLS or demo-session UUID issues occur.
 */
import { json, error } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { createClient } from '@supabase/supabase-js';

import { isDemoModeAllowed, isValidUuid, sanitizeStoragePath } from '#lib/server/security';

const DEFAULT_ARTIST_PROFILE_ID = '8f83f2d0-e1bd-4dd8-b760-5c648413b952';
const MAX_ARTWORKS = 100;
const MAX_TEXT = 500;

function clip(v: unknown, fallback: string): string {
	return (typeof v === 'string' && v.trim() ? v.trim() : fallback).slice(0, MAX_TEXT);
}

/** Accepts only safe storage paths or https URLs; drops anything else. */
function safePath(v: unknown): string | null {
	if (typeof v !== 'string' || !v) return null;
	if (v.length > 2048) return null;
	if (v.startsWith('https://')) return v;
	return sanitizeStoragePath(v);
}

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

export async function POST({ request, locals, fetch }: RequestEvent) {
	try {
		const body = await request.json();
		const { id, title, description, status, artworks } = body;

		if (!title || typeof title !== 'string') {
			throw error(400, 'Gallery title is required.');
		}

		const { user } = await locals.safeGetSession();
		if (!user) {
			throw error(401, 'Authentication required.');
		}
		// Owner always derives from the verified session. Demo users (non-UUID ids) only
		// exist in local demo mode and fall back to the default profile.
		let effectiveOwnerId: string;
		if (isValidUuid(user.id)) {
			effectiveOwnerId = user.id;
		} else if (isDemoModeAllowed()) {
			effectiveOwnerId = DEFAULT_ARTIST_PROFILE_ID;
		} else {
			throw error(403, 'Invalid user identity.');
		}

		const supabase = getAdminClient();
		if (!supabase) {
			return json(
				{ ok: false, error: 'Database service is not configured on the server.' },
				{ status: 503 }
			);
		}
		const galleryId = id && isValidUuid(id) ? id : crypto.randomUUID();

		// Ownership check: callers may only modify galleries they own
		if (id && isValidUuid(id)) {
			const { data: existing } = await supabase
				.from('galleries')
				.select('owner_id')
				.eq('id', galleryId)
				.maybeSingle();
			if (existing && existing.owner_id !== effectiveOwnerId) {
				throw error(403, 'You do not own this gallery.');
			}
		}

		// 1. Ensure profile exists in public.profiles for effectiveOwnerId
		const { data: existingProfile } = await supabase
			.from('profiles')
			.select('id')
			.eq('id', effectiveOwnerId)
			.single();

		if (!existingProfile) {
			await supabase.from('profiles').insert({
				id: effectiveOwnerId,
				username: 'artist',
				display_name: 'Artist',
				role: 'artist',
				approved: false
			});
		}

		// 2. Upsert gallery
		const { error: gErr } = await supabase.from('galleries').upsert({
			id: galleryId,
			owner_id: effectiveOwnerId,
			title: title.trim().slice(0, MAX_TEXT),
			description: description ? String(description).trim().slice(0, 5000) : '',
			status: status === 'published' ? 'published' : 'draft'
		});

		if (gErr) {
			console.error('[gallery/save] Gallery upsert error:', gErr);
			throw error(500, gErr.message);
		}

		// 3. Clear old artworks if updating
		if (id) {
			await supabase
				.from('artworks')
				.delete()
				.eq('gallery_id', galleryId)
				.eq('owner_id', effectiveOwnerId);
		}

		// 4. Insert artworks
		const rawArtworks = (Array.isArray(artworks) ? artworks : []).slice(0, MAX_ARTWORKS);
		const artworkRows = rawArtworks.map((a: Record<string, unknown>, idx: number) => ({
			id: isValidUuid(a.id) ? a.id : crypto.randomUUID(),
			gallery_id: galleryId,
			owner_id: effectiveOwnerId,
			title: clip(a.title, `Artwork ${idx + 1}`),
			artist_name: clip(a.artist_name, 'IRLO'),
			image_path:
				typeof a.image_path === 'string' && a.image_path.startsWith('data:image/')
					? a.image_path.slice(0, 5_000_000)
					: (safePath(a.image_path) ?? ''),
			thumb_path: safePath(a.thumb_path) ?? safePath(a.image_path) ?? '',
			model_path: safePath(a.model_path),
			model_poster_path: safePath(a.model_poster_path),
			model_source: a.model_path ? 'uploaded' : null,
			target_path: safePath(a.target_path),
			trackability_score:
				typeof a.trackability_score === 'number' && Number.isFinite(a.trackability_score)
					? a.trackability_score
					: null,
			sort_order: typeof a.sort_order === 'number' ? a.sort_order : idx
		}));

		if (artworkRows.length > 0) {
			const { error: aErr } = await supabase.from('artworks').insert(artworkRows);
			if (aErr) {
				console.error('[gallery/save] Artworks insert error:', aErr);
				throw error(500, aErr.message);
			}
		}

		// 5. Trigger sync to backend recognizer if published
		if (status === 'published' && artworkRows.length > 0) {
			try {
				await fetch('/api/recognize/sync', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ artworks: artworkRows })
				});
			} catch (syncErr) {
				console.warn('[gallery/save] Background sync warning:', syncErr);
			}
		}

		// 6. Return saved gallery with artworks
		return json({
			ok: true,
			gallery: {
				id: galleryId,
				owner_id: effectiveOwnerId,
				title,
				description,
				status,
				created_at: new Date().toISOString(),
				artworks: artworkRows
			}
		});
	} catch (err: unknown) {
		if (err && typeof err === 'object' && 'status' in err && 'body' in err) {
			// Re-throw SvelteKit HttpError (401/403/400...)
			throw err;
		}
		console.error('[gallery/save] Error:', err);
		return json({ ok: false, error: 'Internal server error.' }, { status: 500 });
	}
}
