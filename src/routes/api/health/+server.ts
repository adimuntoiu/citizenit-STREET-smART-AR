import { json, type RequestHandler } from '@sveltejs/kit';

export const GET: RequestHandler = async () => {
	const candidateUrls = process.env.BACKEND_URL
		? [process.env.BACKEND_URL]
		: ['http://127.0.0.1:8000', 'http://localhost:8000'];

	let lastError: string | null = null;
	for (const url of candidateUrls) {
		try {
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 4000);
			const res = await fetch(new URL('/api/health', url), { signal: controller.signal });
			clearTimeout(timeout);
			if (res.ok) {
				const backendHealth = await res.json();
				return json({
					status: 'ok',
					app: 'ok',
					backend: backendHealth
				});
			} else {
				lastError = `HTTP ${res.status}`;
			}
		} catch (e: unknown) {
			console.warn('[health] backend check failed:', e);
			lastError = 'unreachable';
		}
	}

	return json({
		status: 'degraded',
		app: 'ok',
		backend_error: lastError,
		paintings: [
			'painting-a-solar',
			'painting-b-lunar',
			'irlo1',
			'irlo2',
			'cactus',
			'apolo',
			'fata',
			'neam-furat-caciula-1',
			'ana',
			'colibri1',
			'colibri2',
			'debra',
			'EdiBuhai_1',
			'neam-furat-caciula-2',
			'neam-furat-caciula-3'
		]
	});
};
