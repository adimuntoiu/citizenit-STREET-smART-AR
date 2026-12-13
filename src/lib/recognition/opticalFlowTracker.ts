import type { Point } from '#lib/types';

export interface GrayPyramid {
	w0: number;
	h0: number;
	g0: Uint8Array;
	w1: number;
	h1: number;
	g1: Uint8Array;
}

/** Row-major 3x3 homography matrix `[h0..h8]`. */
export type Mat3 = [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number,
	number
];

export interface FeaturePoint {
	x: number;
	y: number;
}

interface PaintingTrackState {
	corners: Point[];
	features: FeaturePoint[];
	history: Array<{ seq: number; H: Mat3 }>;
}

const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const MAX_TRACK_SIDE = 224;
const MAX_HISTORY = 32;
const MAX_PROPAGATE_LAG_FRAMES = 28;

/** Converts an RGBA pixel buffer to 8-bit grayscale using integer BT.601 weights. */
export function rgbaToGrayscale(rgba: Uint8ClampedArray, w: number, h: number): Uint8Array {
	const len = w * h;
	const gray = new Uint8Array(len);
	for (let i = 0; i < len; i++) {
		const o = i * 4;
		gray[i] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8;
	}
	return gray;
}

/** Builds a 2-level grayscale pyramid (`level 0` full, `level 1` 2x2 box-averaged half-res). */
export function buildPyramid(g0: Uint8Array, w0: number, h0: number): GrayPyramid {
	const w1 = Math.max(2, w0 >> 1);
	const h1 = Math.max(2, h0 >> 1);
	const g1 = new Uint8Array(w1 * h1);

	for (let y = 0; y < h1; y++) {
		const sy = Math.min(h0 - 2, y * 2);
		const row0 = sy * w0;
		const row1 = (sy + 1) * w0;
		const dstRow = y * w1;
		for (let x = 0; x < w1; x++) {
			const sx = Math.min(w0 - 2, x * 2);
			g1[dstRow + x] = (g0[row0 + sx] + g0[row0 + sx + 1] + g0[row1 + sx] + g0[row1 + sx + 1]) >> 2;
		}
	}

	return { w0, h0, g0, w1, h1, g1 };
}

/** Projects a 2D point `(x, y)` through a row-major 3x3 homography `H`. */
export function applyHomography(H: Mat3, x: number, y: number): FeaturePoint {
	const denom = H[6] * x + H[7] * y + H[8];
	if (Math.abs(denom) < 1e-8) {
		return { x, y };
	}
	return {
		x: (H[0] * x + H[1] * y + H[2]) / denom,
		y: (H[3] * x + H[4] * y + H[5]) / denom
	};
}

/** Multiplies two row-major 3x3 homographies (`H2 * H1`). */
export function composeHomographies(H2: Mat3, H1: Mat3): Mat3 {
	return [
		H2[0] * H1[0] + H2[1] * H1[3] + H2[2] * H1[6],
		H2[0] * H1[1] + H2[1] * H1[4] + H2[2] * H1[7],
		H2[0] * H1[2] + H2[1] * H1[5] + H2[2] * H1[8],

		H2[3] * H1[0] + H2[4] * H1[3] + H2[5] * H1[6],
		H2[3] * H1[1] + H2[4] * H1[4] + H2[5] * H1[7],
		H2[3] * H1[2] + H2[4] * H1[5] + H2[5] * H1[8],

		H2[6] * H1[0] + H2[7] * H1[3] + H2[8] * H1[6],
		H2[6] * H1[1] + H2[7] * H1[4] + H2[8] * H1[7],
		H2[6] * H1[2] + H2[7] * H1[5] + H2[8] * H1[8]
	];
}

function bilinearSample(img: Uint8Array, w: number, h: number, x: number, y: number): number {
	const cx = Math.max(0, Math.min(w - 1.001, x));
	const cy = Math.max(0, Math.min(h - 1.001, y));
	const ix = cx | 0;
	const iy = cy | 0;
	const fx = cx - ix;
	const fy = cy - iy;
	const idx = iy * w + ix;
	const v00 = img[idx];
	const v10 = img[idx + 1];
	const v01 = img[idx + w];
	const v11 = img[idx + w + 1];
	return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
}

function shiTomasiScore(img: Uint8Array, w: number, h: number, px: number, py: number): number {
	if (px < 2 || py < 2 || px >= w - 2 || py >= h - 2) return 0;
	let ixx = 0;
	let iyy = 0;
	let ixy = 0;
	for (let dy = -1; dy <= 1; dy++) {
		const row = (py + dy) * w;
		for (let dx = -1; dx <= 1; dx++) {
			const c = row + px + dx;
			const ix = 0.5 * (img[c + 1] - img[c - 1]);
			const iy = 0.5 * (img[c + w] - img[c - w]);
			ixx += ix * ix;
			iyy += iy * iy;
			ixy += ix * iy;
		}
	}
	const tr = ixx + iyy;
	const disc = Math.sqrt(Math.max(0, (ixx - iyy) * (ixx - iyy) + 4 * ixy * ixy));
	return 0.5 * (tr - disc);
}

function interpolateQuadPixel(
	cornersPx: FeaturePoint[],
	s: number,
	t: number
): FeaturePoint {
	const [p0, p1, p2, p3] = cornersPx;
	const topX = p0.x + (p1.x - p0.x) * s;
	const topY = p0.y + (p1.y - p0.y) * s;
	const botX = p3.x + (p2.x - p3.x) * s;
	const botY = p3.y + (p2.y - p3.y) * s;
	return {
		x: topX + (botX - topX) * t,
		y: topY + (botY - topY) * t
	};
}

/**
 * Seeds Shi-Tomasi corner features inside the normalized `[TL, TR, BR, BL]` quad
 * on a 6x6 interior grid, picking the strongest corner in each 5x5 neighborhood.
 */
export function seedFeaturesInQuad(
	pyr: GrayPyramid,
	normCorners: Point[],
	maxPoints = 36
): FeaturePoint[] {
	if (normCorners.length !== 4) return [];
	const { g0, w0, h0 } = pyr;
	const cornersPx = normCorners.map((p) => ({ x: p.x * w0, y: p.y * h0 }));

	const candidates: Array<{ x: number; y: number; score: number }> = [];
	const gridN = 6;

	for (let gy = 0; gy < gridN; gy++) {
		const t = 0.1 + (0.8 * gy) / (gridN - 1);
		for (let gx = 0; gx < gridN; gx++) {
			const s = 0.1 + (0.8 * gx) / (gridN - 1);
			const center = interpolateQuadPixel(cornersPx, s, t);
			const cx = Math.round(center.x);
			const cy = Math.round(center.y);

			let bestX = cx;
			let bestY = cy;
			let bestScore = 0;
			for (let oy = -2; oy <= 2; oy++) {
				const py = cy + oy;
				if (py < 4 || py >= h0 - 4) continue;
				for (let ox = -2; ox <= 2; ox++) {
					const px = cx + ox;
					if (px < 4 || px >= w0 - 4) continue;
					const sc = shiTomasiScore(g0, w0, h0, px, py);
					if (sc > bestScore) {
						bestScore = sc;
						bestX = px;
						bestY = py;
					}
				}
			}

			if (bestScore >= 80) {
				candidates.push({ x: bestX, y: bestY, score: bestScore });
			}
		}
	}

	candidates.sort((a, b) => b.score - a.score);
	return candidates.slice(0, maxPoints).map(({ x, y }) => ({ x, y }));
}

function trackSingleLevel(
	prevImg: Uint8Array,
	currImg: Uint8Array,
	w: number,
	h: number,
	px: number,
	py: number,
	initX: number,
	initY: number
): { x: number; y: number; ok: boolean } {
	const radius = 3;
	const margin = radius + 1.5;
	if (px < margin || py < margin || px >= w - margin || py >= h - margin) {
		return { x: initX, y: initY, ok: false };
	}

	// Precompute template patch & spatial gradients around (px, py) in prevImg
	const winSize = (radius * 2 + 1) * (radius * 2 + 1);
	const patch = new Float64Array(winSize);
	const gxArr = new Float64Array(winSize);
	const gyArr = new Float64Array(winSize);

	let sxx = 0;
	let syy = 0;
	let sxy = 0;
	let k = 0;

	for (let dy = -radius; dy <= radius; dy++) {
		for (let dx = -radius; dx <= radius; dx++) {
			const sx = px + dx;
			const sy = py + dy;
			const val = bilinearSample(prevImg, w, h, sx, sy);
			const ix =
				0.5 *
				(bilinearSample(prevImg, w, h, sx + 1, sy) -
					bilinearSample(prevImg, w, h, sx - 1, sy));
			const iy =
				0.5 *
				(bilinearSample(prevImg, w, h, sx, sy + 1) -
					bilinearSample(prevImg, w, h, sx, sy - 1));
			patch[k] = val;
			gxArr[k] = ix;
			gyArr[k] = iy;
			sxx += ix * ix;
			syy += iy * iy;
			sxy += ix * iy;
			k++;
		}
	}

	const det = sxx * syy - sxy * sxy;
	if (det < 1e-3) {
		return { x: initX, y: initY, ok: false };
	}
	const invDet = 1 / det;

	let qx = initX;
	let qy = initY;
	for (let iter = 0; iter < 5; iter++) {
		if (qx < margin || qy < margin || qx >= w - margin || qy >= h - margin) {
			return { x: qx, y: qy, ok: false };
		}

		let bx = 0;
		let by = 0;
		k = 0;
		for (let dy = -radius; dy <= radius; dy++) {
			for (let dx = -radius; dx <= radius; dx++) {
				const it = bilinearSample(currImg, w, h, qx + dx, qy + dy) - patch[k];
				bx += gxArr[k] * it;
				by += gyArr[k] * it;
				k++;
			}
		}

		const vx = -(syy * bx - sxy * by) * invDet;
		const vy = -(-sxy * bx + sxx * by) * invDet;
		qx += vx;
		qy += vy;
		if (vx * vx + vy * vy < 1e-4) break;
	}

	if (qx < margin || qy < margin || qx >= w - margin || qy >= h - margin) {
		return { x: qx, y: qy, ok: false };
	}

	return { x: qx, y: qy, ok: true };
}

function trackSingleDirection(
	prev: GrayPyramid,
	curr: GrayPyramid,
	px: number,
	py: number
): { x: number; y: number; ok: boolean } {
	// Coarse Level 1 pass
	const l1 = trackSingleLevel(
		prev.g1,
		curr.g1,
		prev.w1,
		prev.h1,
		px * 0.5,
		py * 0.5,
		px * 0.5,
		py * 0.5
	);
	const initX0 = l1.ok ? l1.x * 2 : px;
	const initY0 = l1.ok ? l1.y * 2 : py;

	// Fine Level 0 pass
	return trackSingleLevel(prev.g0, curr.g0, prev.w0, prev.h0, px, py, initX0, initY0);
}

/**
 * Tracks a single Level-0 feature point from `prev` to `curr` using 2-level
 * Pyramidal Lucas-Kanade with Forward-Backward consistency verification.
 */
export function trackPointLK(
	prev: GrayPyramid,
	curr: GrayPyramid,
	px: number,
	py: number
): { x: number; y: number; ok: boolean } {
	const fwd = trackSingleDirection(prev, curr, px, py);
	if (!fwd.ok) return { x: px, y: py, ok: false };

	const bwd = trackSingleDirection(curr, prev, fwd.x, fwd.y);
	if (!bwd.ok) return { x: px, y: py, ok: false };

	const fbErr = Math.hypot(bwd.x - px, bwd.y - py);
	const margin = 4;
	if (
		fbErr > 1.25 ||
		fwd.x < margin ||
		fwd.y < margin ||
		fwd.x >= curr.w0 - margin ||
		fwd.y >= curr.h0 - margin
	) {
		return { x: px, y: py, ok: false };
	}

	return fwd;
}

function solveSquareSystem(A: number[][], b: number[]): number[] | null {
	const n = b.length;
	const M = A.map((row, i) => [...row, b[i]]);
	for (let col = 0; col < n; col++) {
		let pivotRow = col;
		let maxVal = Math.abs(M[col][col]);
		for (let r = col + 1; r < n; r++) {
			const v = Math.abs(M[r][col]);
			if (v > maxVal) {
				maxVal = v;
				pivotRow = r;
			}
		}
		if (maxVal < 1e-12) return null;
		if (pivotRow !== col) {
			const tmp = M[col];
			M[col] = M[pivotRow];
			M[pivotRow] = tmp;
		}
		const pivot = M[col][col];
		for (let r = col + 1; r < n; r++) {
			const f = M[r][col] / pivot;
			if (f === 0) continue;
			for (let c = col; c <= n; c++) {
				M[r][c] -= f * M[col][c];
			}
		}
	}
	const x = new Array<number>(n).fill(0);
	for (let i = n - 1; i >= 0; i--) {
		let sum = M[i][n];
		for (let j = i + 1; j < n; j++) {
			sum -= M[i][j] * x[j];
		}
		x[i] = sum / M[i][i];
	}
	return x;
}

function fitSimilarityLeastSquares(
	src: FeaturePoint[],
	dst: FeaturePoint[],
	indices: number[]
): Mat3 | null {
	if (indices.length < 2) return null;
	// Fit x' = a*x - b*y + tx,  y' = b*x + a*y + ty
	const ata = [
		[0, 0, 0, 0],
		[0, 0, 0, 0],
		[0, 0, 0, 0],
		[0, 0, 0, 0]
	];
	const atb = [0, 0, 0, 0];

	for (const idx of indices) {
		const x = src[idx].x;
		const y = src[idx].y;
		const xp = dst[idx].x;
		const yp = dst[idx].y;

		// Row 1: [x, -y, 1, 0] -> xp
		const r1 = [x, -y, 1, 0];
		// Row 2: [y, x, 0, 1] -> yp
		const r2 = [y, x, 0, 1];
		for (let i = 0; i < 4; i++) {
			atb[i] += r1[i] * xp + r2[i] * yp;
			for (let j = 0; j < 4; j++) {
				ata[i][j] += r1[i] * r1[j] + r2[i] * r2[j];
			}
		}
	}

	const sol = solveSquareSystem(ata, atb);
	if (!sol) return null;
	const [a, b, tx, ty] = sol;
	return [a, -b, tx, b, a, ty, 0, 0, 1];
}

function fitHomographyNormalized(
	src: FeaturePoint[],
	dst: FeaturePoint[],
	indices: number[]
): Mat3 | null {
	if (indices.length < 4) return null;

	const computeNorm = (pts: FeaturePoint[]) => {
		let mx = 0;
		let my = 0;
		for (const i of indices) {
			mx += pts[i].x;
			my += pts[i].y;
		}
		mx /= indices.length;
		my /= indices.length;
		let dist = 0;
		for (const i of indices) {
			dist += Math.hypot(pts[i].x - mx, pts[i].y - my);
		}
		const s = dist > 1e-6 ? (Math.SQRT2 * indices.length) / dist : 1;
		return { mx, my, s };
	};

	const nSrc = computeNorm(src);
	const nDst = computeNorm(dst);

	const ata: number[][] = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
	const atb = new Array<number>(8).fill(0);

	for (const idx of indices) {
		const x = (src[idx].x - nSrc.mx) * nSrc.s;
		const y = (src[idx].y - nSrc.my) * nSrc.s;
		const u = (dst[idx].x - nDst.mx) * nDst.s;
		const v = (dst[idx].y - nDst.my) * nDst.s;

		const r1 = [x, y, 1, 0, 0, 0, -u * x, -u * y];
		const r2 = [0, 0, 0, x, y, 1, -v * x, -v * y];
		for (let i = 0; i < 8; i++) {
			atb[i] += r1[i] * u + r2[i] * v;
			for (let j = 0; j < 8; j++) {
				ata[i][j] += r1[i] * r1[j] + r2[i] * r2[j];
			}
		}
	}

	const h = solveSquareSystem(ata, atb);
	if (!h) return null;

	const Hn: Mat3 = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
	const Tsrc: Mat3 = [nSrc.s, 0, -nSrc.s * nSrc.mx, 0, nSrc.s, -nSrc.s * nSrc.my, 0, 0, 1];
	const invS = 1 / nDst.s;
	const TdstInv: Mat3 = [invS, 0, nDst.mx, 0, invS, nDst.my, 0, 0, 1];
	const H = composeHomographies(TdstInv, composeHomographies(Hn, Tsrc));
	if (Math.abs(H[8]) < 1e-8) return null;
	const inv8 = 1 / H[8];
	return H.map((v) => v * inv8) as Mat3;
}

/**
 * Estimates a robust 2D frame-to-frame warp (`Mat3`) from matched feature pairs
 * using deterministic-stride RANSAC similarity + optional 8-DOF homography refinement.
 */
export function estimateWarpMatrix(
	src: FeaturePoint[],
	dst: FeaturePoint[],
	frameW = MAX_TRACK_SIDE,
	frameH = MAX_TRACK_SIDE
): { H: Mat3; inliers: number } | null {
	const n = Math.min(src.length, dst.length);
	if (n < 4) return null;

	let bestInliers: number[] = [];
	const threshSq = 1.5 * 1.5;

	for (let iter = 0; iter < 24; iter++) {
		const i0 = (iter * 7) % n;
		const i1 = (i0 + 1 + (iter % Math.max(1, n - 1))) % n;
		if (i0 === i1) continue;
		const dSrc = Math.hypot(src[i1].x - src[i0].x, src[i1].y - src[i0].y);
		if (dSrc < 4) continue;

		const candH = fitSimilarityLeastSquares(src, dst, [i0, i1]);
		if (!candH) continue;

		const inliers: number[] = [];
		for (let k = 0; k < n; k++) {
			const p = applyHomography(candH, src[k].x, src[k].y);
			const dx = p.x - dst[k].x;
			const dy = p.y - dst[k].y;
			if (dx * dx + dy * dy <= threshSq) {
				inliers.push(k);
			}
		}

		if (inliers.length > bestInliers.length) {
			bestInliers = inliers;
		}
	}

	if (bestInliers.length < 4) return null;

	const simH = fitSimilarityLeastSquares(src, dst, bestInliers);
	if (!simH) return null;

	const computeRmse = (H: Mat3, indices: number[]) => {
		let sum = 0;
		for (const k of indices) {
			const p = applyHomography(H, src[k].x, src[k].y);
			sum += (p.x - dst[k].x) ** 2 + (p.y - dst[k].y) ** 2;
		}
		return Math.sqrt(sum / indices.length);
	};

	const simRmse = computeRmse(simH, bestInliers);
	let finalH = simH;

	if (bestInliers.length >= 10) {
		let mx = 0;
		let my = 0;
		for (const k of bestInliers) {
			mx += src[k].x;
			my += src[k].y;
		}
		mx /= bestInliers.length;
		my /= bestInliers.length;
		let vx = 0;
		let vy = 0;
		for (const k of bestInliers) {
			vx += (src[k].x - mx) ** 2;
			vy += (src[k].y - my) ** 2;
		}
		const stdX = Math.sqrt(vx / bestInliers.length);
		const stdY = Math.sqrt(vy / bestInliers.length);

		if (stdX > 6 && stdY > 6) {
			const homH = fitHomographyNormalized(src, dst, bestInliers);
			if (homH) {
				const projMag = Math.abs(homH[6] * frameW) + Math.abs(homH[7] * frameH);
				const homRmse = computeRmse(homH, bestInliers);
				if (projMag < 0.35 && homRmse < simRmse) {
					finalH = homH;
				}
			}
		}
	}

	return { H: finalH, inliers: bestInliers.length };
}

function quadAreaPx(pts: FeaturePoint[]): number {
	let area = 0;
	for (let i = 0; i < pts.length; i++) {
		const j = (i + 1) % pts.length;
		area += pts[i].x * pts[j].y - pts[j].x * pts[i].y;
	}
	return 0.5 * area;
}

function isConvexQuadPx(pts: FeaturePoint[]): boolean {
	if (pts.length !== 4) return false;
	let sign = 0;
	for (let i = 0; i < 4; i++) {
		const a = pts[i];
		const b = pts[(i + 1) % 4];
		const c = pts[(i + 2) % 4];
		const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
		if (Math.abs(cross) < 1e-4) return false;
		const s = cross > 0 ? 1 : -1;
		if (sign === 0) sign = s;
		else if (sign !== s) return false;
	}
	return true;
}

/**
 * Client-side camera-rate Pyramidal Lucas-Kanade tracker with motion history
 * for compensating server round-trip recognition latency.
 */
export class OpticalFlowTracker {
	frameSeq = 0;
	trackFps = 0;
	activePoints = 0;

	private prevPyr: GrayPyramid | null = null;
	private currPyr: GrayPyramid | null = null;
	private states = new Map<string, PaintingTrackState>();
	private lastFrameAt = 0;

	private canvas: HTMLCanvasElement | null = null;
	private ctx: CanvasRenderingContext2D | null = null;

	reset(): void {
		this.prevPyr = null;
		this.currPyr = null;
		this.states.clear();
		this.frameSeq = 0;
		this.trackFps = 0;
		this.activePoints = 0;
		this.lastFrameAt = 0;
	}

	/** Pushes an already-grayscale frame (used in unit tests and video capture). */
	pushGrayFrame(g0: Uint8Array, w0: number, h0: number, nowMs = performance.now()): boolean {
		if (w0 < 16 || h0 < 16 || g0.length < w0 * h0) return false;
		this.prevPyr = this.currPyr;
		this.currPyr = buildPyramid(g0, w0, h0);
		this.frameSeq += 1;

		if (this.lastFrameAt > 0) {
			const dt = nowMs - this.lastFrameAt;
			if (dt > 1 && dt < 500) {
				const instFps = 1000 / dt;
				this.trackFps =
					this.trackFps === 0 ? instFps : this.trackFps * 0.75 + instFps * 0.25;
			}
		}
		this.lastFrameAt = nowMs;
		return true;
	}

	/** Captures the latest video frame into a <=224px grayscale pyramid. */
	captureVideoFrame(videoEl: HTMLVideoElement, nowMs = performance.now()): boolean {
		const vw = videoEl.videoWidth;
		const vh = videoEl.videoHeight;
		if (!vw || !vh || videoEl.readyState < 2 || typeof document === 'undefined') {
			return false;
		}

		const scale = Math.min(1, MAX_TRACK_SIDE / Math.max(vw, vh));
		const tw = Math.max(16, Math.round(vw * scale));
		const th = Math.max(16, Math.round(vh * scale));

		if (!this.canvas) {
			this.canvas = document.createElement('canvas');
			this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
		}
		if (!this.canvas || !this.ctx) return false;

		if (this.canvas.width !== tw || this.canvas.height !== th) {
			this.canvas.width = tw;
			this.canvas.height = th;
		}

		this.ctx.drawImage(videoEl, 0, 0, tw, th);
		const imgData = this.ctx.getImageData(0, 0, tw, th);
		const gray = rgbaToGrayscale(imgData.data, tw, th);
		return this.pushGrayFrame(gray, tw, th, nowMs);
	}

	/** Advances a tracked painting's normalized corners from `prevPyr` to `currPyr`. */
	trackPainting(id: string): Point[] | null {
		if (!this.prevPyr || !this.currPyr) return null;
		const st = this.states.get(id);
		if (!st || st.corners.length !== 4 || st.features.length < 4) return null;

		const { w0, h0 } = this.currPyr;
		const srcPts: FeaturePoint[] = [];
		const dstPts: FeaturePoint[] = [];

		for (const f of st.features) {
			const res = trackPointLK(this.prevPyr, this.currPyr, f.x, f.y);
			if (res.ok) {
				srcPts.push(f);
				dstPts.push({ x: res.x, y: res.y });
			}
		}

		const warp = estimateWarpMatrix(srcPts, dstPts, w0, h0);
		if (!warp) return null;

		const oldPx = st.corners.map((p) => ({ x: p.x * w0, y: p.y * h0 }));
		const newPx = oldPx.map((p) => applyHomography(warp.H, p.x, p.y));

		const oldArea = Math.abs(quadAreaPx(oldPx));
		const newArea = Math.abs(quadAreaPx(newPx));
		const areaRatio = oldArea > 1e-4 ? newArea / oldArea : 1;

		if (!isConvexQuadPx(newPx) || areaRatio < 0.65 || areaRatio > 1.55) {
			return null;
		}

		const normNew: Point[] = newPx.map((p) => ({ x: p.x / w0, y: p.y / h0 }));
		const inBounds = normNew.every(
			(p) => p.x >= -0.5 && p.x <= 1.5 && p.y >= -0.5 && p.y <= 1.5
		);
		if (!inBounds) return null;

		st.corners = normNew;
		st.features = dstPts;
		st.history.push({ seq: this.frameSeq, H: warp.H });
		if (st.history.length > MAX_HISTORY) {
			st.history.shift();
		}

		if (st.features.length < 14) {
			const fresh = seedFeaturesInQuad(this.currPyr, normNew);
			if (fresh.length >= 4) {
				st.features = fresh;
			}
		}

		this.activePoints = st.features.length;
		return normNew;
	}

	/**
	 * Reconciles a delayed backend detection captured at `seqAtCapture` with the
	 * current camera frame by composing intervening optical-flow warps forward.
	 */
	reconcileServerCorners(id: string, seqAtCapture: number, serverCorners: Point[]): Point[] {
		if (serverCorners.length !== 4 || !this.currPyr) {
			return serverCorners;
		}

		const { w0, h0 } = this.currPyr;
		const st = this.states.get(id);
		let authoritative = serverCorners.map((p) => ({ x: p.x, y: p.y }));

		if (st && this.frameSeq - seqAtCapture <= MAX_PROPAGATE_LAG_FRAMES) {
			const steps = st.history.filter((h) => h.seq > seqAtCapture);
			if (steps.length > 0) {
				let H_accum: Mat3 = [...IDENTITY_MAT3];
				for (const s of steps) {
					H_accum = composeHomographies(s.H, H_accum);
				}

				const srvPx = serverCorners.map((p) => ({ x: p.x * w0, y: p.y * h0 }));
				const propPx = srvPx.map((p) => applyHomography(H_accum, p.x, p.y));
				const srvArea = Math.abs(quadAreaPx(srvPx));
				const propArea = Math.abs(quadAreaPx(propPx));
				const ratio = srvArea > 1e-4 ? propArea / srvArea : 1;

				if (isConvexQuadPx(propPx) && ratio >= 0.4 && ratio <= 2.5) {
					authoritative = propPx.map((p) => ({ x: p.x / w0, y: p.y / h0 }));
				}
			}
		}

		if (st && st.corners.length === 4) {
			const span = Math.max(
				1e-4,
				Math.hypot(authoritative[1].x - authoritative[0].x, authoritative[1].y - authoritative[0].y)
			);
			let meanDist = 0;
			for (let i = 0; i < 4; i++) {
				meanDist += Math.hypot(authoritative[i].x - st.corners[i].x, authoritative[i].y - st.corners[i].y);
			}
			meanDist /= 4;

			if (meanDist < 0.08 * span) {
				authoritative = authoritative.map((a, i) => ({
					x: st.corners[i].x + (a.x - st.corners[i].x) * 0.35,
					y: st.corners[i].y + (a.y - st.corners[i].y) * 0.35
				}));
			}
		}

		const freshFeatures = seedFeaturesInQuad(this.currPyr, authoritative);
		const retainedHistory = st ? st.history.filter((h) => h.seq > seqAtCapture) : [];

		this.states.set(id, {
			corners: authoritative,
			features: freshFeatures,
			history: retainedHistory
		});
		this.activePoints = freshFeatures.length;

		return authoritative;
	}

	/** Removes tracking states for paintings no longer active. */
	pruneToIds(activeIds: Set<string>): void {
		for (const key of this.states.keys()) {
			if (!activeIds.has(key)) {
				this.states.delete(key);
			}
		}
	}
}
