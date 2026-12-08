/**
 * POST /api/recognize/sync
 *
 * Called by galleryService after publishing a gallery so the Python
 * OpenCV recognizer indexes newly uploaded artist artworks.
 *
 * Saves images to backend/data/paintings/ and updates backend/data/paintings.json,
 * which triggers the Python worker's hot-reload watcher.
 */
import { json, error } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { isSafeRemoteUrl } from '#lib/server/security';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_SYNC_ARTWORKS = 100;

interface SyncArtwork {
	id: string;
	title: string;
	artist_name?: string;
	image_path: string;
	model_path?: string | null;
}

export async function POST({ request, locals }: RequestEvent) {
	const { user } = await locals.safeGetSession();
	if (!user) {
		throw error(401, 'Authentication required.');
	}

	let artworks: SyncArtwork[] = [];
	try {
		const body = await request.json();
		if (Array.isArray(body?.artworks)) {
			artworks = body.artworks.slice(0, MAX_SYNC_ARTWORKS);
		}
	} catch {
		// body may be empty on simple touch calls
	}

	try {
		const fsModName = 'fs';
		const pathModName = 'path';
		const bufferModName = 'buffer';
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const fs = (await import(/* @vite-ignore */ fsModName)) as any;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const path = (await import(/* @vite-ignore */ pathModName)) as any;
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const { Buffer: nodeBuffer } = (await import(/* @vite-ignore */ bufferModName)) as any;

		const paintingsDir = path.resolve('backend/data/paintings');
		if (!fs.existsSync(paintingsDir)) {
			fs.mkdirSync(paintingsDir, { recursive: true });
		}

		const paintingsJsonPath = path.resolve('backend/data/paintings.json');
		let currentCatalog: Array<{
			id: string;
			title: string;
			artist: string;
			image: string;
			model_path?: string;
		}> = [];

		if (fs.existsSync(paintingsJsonPath)) {
			try {
				currentCatalog = JSON.parse(fs.readFileSync(paintingsJsonPath, 'utf-8'));
			} catch {
				currentCatalog = [];
			}
		}

		let catalogUpdated = false;

		for (const art of artworks) {
			if (typeof art?.id !== 'string' || typeof art?.image_path !== 'string') continue;
			if (!art.id || !art.image_path) continue;
			const safeId = art.id.replace(/[^a-zA-Z0-9_-]/g, '_');
			let imageFileName = `${safeId}.png`;
			const imageDestPath = path.join(paintingsDir, imageFileName);

			if (art.image_path.startsWith('data:image/')) {
				try {
					const base64Data = art.image_path.split(',')[1];
					if (base64Data && base64Data.length <= MAX_IMAGE_BYTES * 1.4) {
						fs.writeFileSync(imageDestPath, nodeBuffer.from(base64Data, 'base64'));
						catalogUpdated = true;
					}
				} catch (imgErr) {
					console.warn('[recognize/sync] Failed to save data URL:', { id: art.id, err: imgErr });
				}
			} else if (art.image_path.startsWith('http://') || art.image_path.startsWith('https://')) {
				// SSRF guard: https + public hosts only, no redirects, size-capped
				if (!isSafeRemoteUrl(art.image_path)) {
					console.warn('[recognize/sync] Blocked unsafe image URL:', { safeId });
					continue;
				}
				try {
					const res = await fetch(art.image_path, {
						redirect: 'error',
						signal: AbortSignal.timeout(10_000)
					});
					const len = Number(res.headers.get('content-length') ?? 0);
					const ctype = res.headers.get('content-type') ?? '';
					if (res.ok && ctype.startsWith('image/') && len <= MAX_IMAGE_BYTES) {
						const buf = nodeBuffer.from(await res.arrayBuffer());
						if (buf.length <= MAX_IMAGE_BYTES) {
							fs.writeFileSync(imageDestPath, buf);
							catalogUpdated = true;
						}
					}
				} catch (fetchErr) {
					console.warn('[recognize/sync] Failed to fetch image URL:', { id: art.id, err: fetchErr });
				}
			} else if (!art.image_path.startsWith('/')) {
				// Local catalog filename: strip any directory component (path traversal)
				const base = path.basename(art.image_path.replace(/\\/g, '/'));
				if (!/^[A-Za-z0-9._-]{1,128}$/.test(base) || base.startsWith('.')) continue;
				imageFileName = base;
			}

			const existingIdx = currentCatalog.findIndex((c) => c.id === art.id);
			const entry = {
				id: art.id,
				title: String(art.title || 'Untitled').slice(0, 200),
				artist: String(art.artist_name || 'Artist').slice(0, 200),
				image: imageFileName,
				model_path:
					typeof art.model_path === 'string' &&
					(art.model_path.startsWith('https://') ||
						(art.model_path.startsWith('/') && !art.model_path.startsWith('//'))) &&
					!art.model_path.includes('..')
						? art.model_path
						: '/demo/models/default.glb'
			};

			if (existingIdx >= 0) {
				currentCatalog[existingIdx] = entry;
			} else {
				currentCatalog.push(entry);
			}
			catalogUpdated = true;
		}

		if (catalogUpdated || !fs.existsSync(paintingsJsonPath)) {
			fs.writeFileSync(paintingsJsonPath, JSON.stringify(currentCatalog, null, 2), 'utf-8');
		} else {
			// Touch mtime to notify file watcher
			const now = new Date();
			fs.utimesSync(paintingsJsonPath, now, now);
		}

		return json({
			ok: true,
			count: currentCatalog.length,
			message: `Detector synced with ${artworks.length} artworks`
		});
	} catch (err) {
		console.error('[recognize/sync] Failed to sync artworks:', err);
		return json({ ok: false, message: 'Sync failed.' }, { status: 500 });
	}
}
