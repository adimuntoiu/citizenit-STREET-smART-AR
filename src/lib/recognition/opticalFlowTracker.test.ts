import { describe, it, expect } from 'vitest';
import type { Point } from '#lib/types';
import { OpticalFlowTracker } from './opticalFlowTracker';

function makeTexturedGrayImage(
	w: number,
	h: number,
	transformFn: (x: number, y: number) => { x: number; y: number }
): Uint8Array {
	const out = new Uint8Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const p = transformFn(x, y);
			const v =
				128 +
				45 * Math.sin(p.x * 0.07) * Math.cos(p.y * 0.06) +
				35 * Math.sin((p.x + p.y) * 0.15) +
				25 * Math.cos((p.x - p.y) * 0.29) +
				15 * Math.sin(p.x * 0.43);
			out[y * w + x] = Math.max(0, Math.min(255, Math.round(v)));
		}
	}
	return out;
}

function meanCornerErrorPx(a: Point[], b: Point[], w: number, h: number): number {
	let sum = 0;
	for (let i = 0; i < 4; i++) {
		sum += Math.hypot((a[i].x - b[i].x) * w, (a[i].y - b[i].y) * h);
	}
	return sum / 4;
}

describe('OpticalFlowTracker', () => {
	const W = 224;
	const H = 168;
	const baseCornersPx = [
		{ x: 60, y: 36 },
		{ x: 164, y: 36 },
		{ x: 164, y: 132 },
		{ x: 60, y: 132 }
	];
	const baseCornersNorm: Point[] = baseCornersPx.map((p) => ({ x: p.x / W, y: p.y / H }));

	it('tracks multi-frame translation with sub-pixel accuracy', () => {
		const tracker = new OpticalFlowTracker();
		const g0 = makeTexturedGrayImage(W, H, (x, y) => ({ x, y }));
		tracker.pushGrayFrame(g0, W, H, 100);
		tracker.reconcileServerCorners('painting-1', 1, baseCornersNorm);

		let tracked = baseCornersNorm;
		const dx = 5;
		const dy = -3;
		for (let step = 1; step <= 4; step++) {
			const tx = step * dx;
			const ty = step * dy;
			const g = makeTexturedGrayImage(W, H, (x, y) => ({ x: x - tx, y: y - ty }));
			tracker.pushGrayFrame(g, W, H, 100 + step * 16);
			const next = tracker.trackPainting('painting-1');
			expect(next).not.toBeNull();
			tracked = next!;
		}

		const expected: Point[] = baseCornersPx.map((p) => ({
			x: (p.x + 4 * dx) / W,
			y: (p.y + 4 * dy) / H
		}));
		expect(meanCornerErrorPx(tracked, expected, W, H)).toBeLessThan(1.0);
	});

	it('tracks combined scale and rotation motion accurately', () => {
		const tracker = new OpticalFlowTracker();
		const cx = W / 2;
		const cy = H / 2;
		const g0 = makeTexturedGrayImage(W, H, (x, y) => ({ x, y }));
		tracker.pushGrayFrame(g0, W, H, 100);
		tracker.reconcileServerCorners('painting-2', 1, baseCornersNorm);

		const totalScale = 1.03 ** 3;
		const totalRad = (2 * 3 * Math.PI) / 180;
		let tracked = baseCornersNorm;

		for (let step = 1; step <= 3; step++) {
			const s = 1.03 ** step;
			const th = (2 * step * Math.PI) / 180;
			const c = Math.cos(th);
			const sn = Math.sin(th);
			// Inverse map from screen (x,y) back to reference coords
			const g = makeTexturedGrayImage(W, H, (x, y) => {
				const ux = (x - cx) / s;
				const uy = (y - cy) / s;
				return {
					x: ux * c + uy * sn + cx,
					y: -ux * sn + uy * c + cy
				};
			});
			tracker.pushGrayFrame(g, W, H, 100 + step * 16);
			const next = tracker.trackPainting('painting-2');
			expect(next).not.toBeNull();
			tracked = next!;
		}

		const c = Math.cos(totalRad);
		const sn = Math.sin(totalRad);
		const expected: Point[] = baseCornersPx.map((p) => {
			const rx = (p.x - cx) * totalScale;
			const ry = (p.y - cy) * totalScale;
			return {
				x: (rx * c - ry * sn + cx) / W,
				y: (rx * sn + ry * c + cy) / H
			};
		});

		expect(meanCornerErrorPx(tracked, expected, W, H)).toBeLessThan(1.5);
	});

	it('propagates delayed server detections forward across RTT frames without snapping backward', () => {
		const tracker = new OpticalFlowTracker();
		const g1 = makeTexturedGrayImage(W, H, (x, y) => ({ x, y }));
		tracker.pushGrayFrame(g1, W, H, 100);
		tracker.reconcileServerCorners('painting-3', 1, baseCornersNorm);

		// Simulate 3 subsequent frames arriving while server request from seq=1 was in flight
		const dxPerFrame = 4.5;
		const dyPerFrame = 2.0;
		for (let step = 1; step <= 3; step++) {
			const tx = step * dxPerFrame;
			const ty = step * dyPerFrame;
			const g = makeTexturedGrayImage(W, H, (x, y) => ({ x: x - tx, y: y - ty }));
			tracker.pushGrayFrame(g, W, H, 100 + step * 16);
			tracker.trackPainting('painting-3');
		}

		// Now stale backend response from seq=1 returns with baseCornersNorm
		const reconciled = tracker.reconcileServerCorners('painting-3', 1, baseCornersNorm);
		const expectedFrame4: Point[] = baseCornersPx.map((p) => ({
			x: (p.x + 3 * dxPerFrame) / W,
			y: (p.y + 3 * dyPerFrame) / H
		}));

		expect(meanCornerErrorPx(reconciled, expectedFrame4, W, H)).toBeLessThan(1.5);
	});
});
