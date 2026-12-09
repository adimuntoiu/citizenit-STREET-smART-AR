import * as THREE from 'three';
import type { Point } from '../types';
import type {
	LandmarkAxisConvention,
	LandmarkCorrespondence,
	ModelSpec
} from '../manifest/types';
import { computeNormalizationParams, type Vec3Tuple } from './modelNormalization';

export type ModelAlignmentMode = 'photo' | 'landmarks';

export interface LandmarkPointResidual {
	name: string;
	/** Normalized [0..1, 0..1] target pixel location on the reference image. */
	targetNorm: [number, number];
	/** Normalized [0..1, 0..1] reprojected 3D vertex location under the active mode. */
	projectedNorm: [number, number];
	errorPx: number;
}

export interface LandmarkAlignmentDiagnostics {
	mode: ModelAlignmentMode;
	landmarkCount: number;
	photoRmsePx: number;
	landmarkRmsePx: number;
	activeRmsePx: number;
	points: LandmarkPointResidual[];
}

export interface LandmarkSolveResult {
	matrix: THREE.Matrix4;
	rmsePx: number;
	points: LandmarkPointResidual[];
}

const DEG_TO_RAD = Math.PI / 180;

/** Maps authoring-space coordinates to glTF Y-up coordinates. */
export function toGltfPoint(
	model: [number, number, number],
	convention: LandmarkAxisConvention = 'blenderZUp'
): [number, number, number] {
	if (convention === 'blenderZUp') {
		return [model[0], model[2], -model[1]];
	}
	return [model[0], model[1], model[2]];
}

/** Solves a square linear system `A x = b` via Gaussian elimination with partial pivoting. */
export function solveLinearSystem(A: number[][], b: number[]): number[] | null {
	const n = b.length;
	if (n === 0 || A.length !== n) return null;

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
			const factor = M[r][col] / pivot;
			if (factor === 0) continue;
			for (let c = col; c <= n; c++) {
				M[r][c] -= factor * M[col][c];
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

function solveLeastSquares(rows: number[][], rhs: number[], cols: number): number[] | null {
	const ata: number[][] = Array.from({ length: cols }, () => new Array<number>(cols).fill(0));
	const atb: number[] = new Array<number>(cols).fill(0);

	for (let r = 0; r < rows.length; r++) {
		const row = rows[r];
		const y = rhs[r];
		for (let i = 0; i < cols; i++) {
			const ri = row[i];
			if (ri === 0) continue;
			atb[i] += ri * y;
			for (let j = i; j < cols; j++) {
				ata[i][j] += ri * row[j];
			}
		}
	}
	for (let i = 0; i < cols; i++) {
		for (let j = 0; j < i; j++) {
			ata[i][j] = ata[j][i];
		}
	}

	return solveLinearSystem(ata, atb);
}

function spanOf(vals: number[]): number {
	let min = Infinity;
	let max = -Infinity;
	for (const v of vals) {
		if (v < min) min = v;
		if (v > max) max = v;
	}
	return max > min ? max - min : 0;
}

/**
 * Solves a regularized 3D affine placement matrix (`4×4`, bottom row `[0,0,0,1]`)
 * that projects the 3D landmark points onto their exact reference image pixels
 * under the live AR perspective camera at `cameraDistance` canvas-widths.
 */
export function solveLandmarkAlignment(opts: {
	imageSize: [number, number];
	landmarks: LandmarkCorrespondence[];
	axisConvention?: LandmarkAxisConvention;
	rawMin?: [number, number, number];
	cameraDistance?: number;
	regularization?: number;
}): LandmarkSolveResult {
	const [W, H] = opts.imageSize;
	const convention = opts.axisConvention ?? 'blenderZUp';
	const Z_ar = Math.max(0.8, opts.cameraDistance ?? 2.2);
	const reg = opts.regularization ?? 0.08;

	const gltfPts = opts.landmarks.map((lm) => toGltfPoint(lm.model, convention));
	const uvPts = opts.landmarks.map(
		(lm): [number, number] => [(lm.pixel[0] - W / 2) / W, -(lm.pixel[1] - H / 2) / W]
	);

	const spanU = spanOf(uvPts.map((p) => p[0]));
	const spanV = spanOf(uvPts.map((p) => p[1]));
	const spanGx = spanOf(gltfPts.map((p) => p[0]));
	const spanGy = spanOf(gltfPts.map((p) => p[1]));

	const sz = 0.5 * (spanU / Math.max(1e-6, spanGx) + spanV / Math.max(1e-6, spanGy));
	let minGz = opts.rawMin?.[2] ?? Infinity;
	for (const p of gltfPts) {
		if (p[2] < minGz) minGz = p[2];
	}
	if (!Number.isFinite(minGz)) minGz = 0;

	const m2Prior: [number, number, number, number] = [0, 0, sz, -sz * minGz];

	const rows: number[][] = [];
	const rhs: number[] = [];

	for (let i = 0; i < opts.landmarks.length; i++) {
		const [gx, gy, gz] = gltfPts[i];
		const [u, v] = uvPts[i];
		const ph = [gx, gy, gz, 1];
		rows.push([...ph, 0, 0, 0, 0, ...ph.map((c) => (u / Z_ar) * c)]);
		rhs.push(u);
		rows.push([0, 0, 0, 0, ...ph, ...ph.map((c) => (v / Z_ar) * c)]);
		rhs.push(v);
	}

	const weights = [reg, reg, reg * 0.5, reg * 2.0];
	for (let k = 0; k < 4; k++) {
		const rRow = new Array<number>(12).fill(0);
		rRow[8 + k] = weights[k];
		rows.push(rRow);
		rhs.push(weights[k] * m2Prior[k]);
	}

	const sol = solveLeastSquares(rows, rhs, 12);
	const m0 = sol ? sol.slice(0, 4) : [sz, 0, 0, 0];
	const m1 = sol ? sol.slice(4, 8) : [0, sz, 0, 0];
	const m2 = sol ? sol.slice(8, 12) : [...m2Prior];

	const matrix = new THREE.Matrix4().set(
		m0[0], m0[1], m0[2], m0[3],
		m1[0], m1[1], m1[2], m1[3],
		m2[0], m2[1], m2[2], m2[3],
		0, 0, 0, 1
	);

	let sqErrSum = 0;
	const points: LandmarkPointResidual[] = opts.landmarks.map((lm, i) => {
		const [gx, gy, gz] = gltfPts[i];
		const xc = m0[0] * gx + m0[1] * gy + m0[2] * gz + m0[3];
		const yc = m1[0] * gx + m1[1] * gy + m1[2] * gz + m1[3];
		const zc = m2[0] * gx + m2[1] * gy + m2[2] * gz + m2[3];
		const denom = Math.max(0.15, 1 - zc / Z_ar);
		const uPred = xc / denom;
		const vPred = yc / denom;
		const pxPred = uPred * W + W / 2;
		const pyPred = -vPred * W + H / 2;
		const errorPx = Math.hypot(pxPred - lm.pixel[0], pyPred - lm.pixel[1]);
		sqErrSum += errorPx * errorPx;
		return {
			name: lm.name,
			targetNorm: [lm.pixel[0] / W, lm.pixel[1] / H],
			projectedNorm: [pxPred / W, pyPred / H],
			errorPx: Math.round(errorPx * 10) / 10
		};
	});

	const rmsePx =
		points.length > 0 ? Math.round(Math.sqrt(sqErrSum / points.length) * 10) / 10 : 0;

	return { matrix, rmsePx, points };
}

/**
 * Evaluates landmark reprojection error under standard "Photo Fit" bounding-box
 * normalization (`computeNormalizationParams` + `offset`/`rotation`/`scale`),
 * without mutating `root`.
 */
export function evaluatePhotoModeLandmarks(opts: {
	root: THREE.Group;
	spec?: Partial<ModelSpec>;
	imageSize: [number, number];
	landmarks: LandmarkCorrespondence[];
	axisConvention?: LandmarkAxisConvention;
	cameraDistance?: number;
}): { rmsePx: number; points: LandmarkPointResidual[] } {
	const [W, H] = opts.imageSize;
	const convention = opts.axisConvention ?? 'blenderZUp';
	const Z_ar = Math.max(0.8, opts.cameraDistance ?? 2.2);

	const rawMin = (opts.root.userData.rawMin as Vec3Tuple | undefined) ?? [-0.5, -0.5, -0.25];
	const rawMax = (opts.root.userData.rawMax as Vec3Tuple | undefined) ?? [0.5, 0.5, 0.25];
	const params = computeNormalizationParams(rawMin, rawMax, opts.spec);

	const offset = opts.spec?.offset ?? [0, 0, 0];
	const rotation = opts.spec?.rotation ?? [0, 0, 0];
	const scale = opts.spec?.scale ?? 1;
	const axisConv = opts.spec?.axisConvention ?? 'yUp';

	const mAxis = new THREE.Matrix4().makeRotationX(axisConv === 'zUp' ? -Math.PI / 2 : 0);
	const mScaleFlip = new THREE.Matrix4().makeScale(
		params.fitScaleVec[0],
		params.fitScaleVec[1],
		params.fitScaleVec[2]
	);
	const mPivot = new THREE.Matrix4().makeTranslation(
		params.pivotShift[0],
		params.pivotShift[1],
		params.pivotShift[2]
	);
	const mPlacement = new THREE.Matrix4().compose(
		new THREE.Vector3(offset[0] ?? 0, offset[1] ?? 0, offset[2] ?? 0),
		new THREE.Quaternion().setFromEuler(
			new THREE.Euler(
				(rotation[0] ?? 0) * DEG_TO_RAD,
				(rotation[1] ?? 0) * DEG_TO_RAD,
				(rotation[2] ?? 0) * DEG_TO_RAD,
				'XYZ'
			)
		),
		new THREE.Vector3(scale, scale, scale)
	);

	const total = new THREE.Matrix4()
		.multiplyMatrices(mPlacement, mPivot)
		.multiply(mScaleFlip)
		.multiply(mAxis);

	let sqErrSum = 0;
	const vec = new THREE.Vector3();
	const points: LandmarkPointResidual[] = opts.landmarks.map((lm) => {
		const [gx, gy, gz] = toGltfPoint(lm.model, convention);
		vec.set(gx, gy, gz).applyMatrix4(total);
		const denom = Math.max(0.15, 1 - vec.z / Z_ar);
		const uPred = vec.x / denom;
		const vPred = vec.y / denom;
		const pxPred = uPred * W + W / 2;
		const pyPred = -vPred * W + H / 2;
		const errorPx = Math.hypot(pxPred - lm.pixel[0], pyPred - lm.pixel[1]);
		sqErrSum += errorPx * errorPx;
		return {
			name: lm.name,
			targetNorm: [lm.pixel[0] / W, lm.pixel[1] / H],
			projectedNorm: [pxPred / W, pyPred / H],
			errorPx: Math.round(errorPx * 10) / 10
		};
	});

	const rmsePx =
		points.length > 0 ? Math.round(Math.sqrt(sqErrSum / points.length) * 10) / 10 : 0;

	return { rmsePx, points };
}

/**
 * Applies a solved 3D landmark alignment matrix directly to `placementGroup`,
 * bypassing the bounding-box normalization transforms on its child groups.
 */
export function applyLandmarkMatrixOnRoot(root: THREE.Group, matrix: THREE.Matrix4): void {
	const axisGroup = root.userData.axisGroup as THREE.Group | undefined;
	const scaleFlipGroup = root.userData.scaleFlipGroup as THREE.Group | undefined;
	const pivotGroup = root.userData.pivotGroup as THREE.Group | undefined;
	const placementGroup = root.userData.placementGroup as THREE.Group | undefined;

	if (!axisGroup || !scaleFlipGroup || !pivotGroup || !placementGroup) {
		return;
	}

	axisGroup.rotation.set(0, 0, 0);
	scaleFlipGroup.scale.set(1, 1, 1);
	pivotGroup.position.set(0, 0, 0);

	placementGroup.matrixAutoUpdate = false;
	placementGroup.matrix.copy(matrix);
	placementGroup.matrixWorldNeedsUpdate = true;
}

/**
 * Projects a normalized `[s, t]` coordinate on the reference image (`[0,0]=TL`, `[1,1]=BR`)
 * into a detected 4-corner quad `[TL, TR, BR, BL]` via exact 2D projective homography.
 */
export function projectNormalizedPointToQuad(s: number, t: number, quad: Point[]): Point {
	if (quad.length !== 4) return { x: 0, y: 0 };

	const [p0, p1, p2, p3] = quad;
	const dx1 = p1.x - p2.x;
	const dx2 = p3.x - p2.x;
	const sumX = p0.x - p1.x + p2.x - p3.x;

	const dy1 = p1.y - p2.y;
	const dy2 = p3.y - p2.y;
	const sumY = p0.y - p1.y + p2.y - p3.y;

	const det = dx1 * dy2 - dx2 * dy1;
	if (Math.abs(det) < 1e-6) {
		// Bilinear fallback for degenerate quads
		const topX = p0.x + (p1.x - p0.x) * s;
		const topY = p0.y + (p1.y - p0.y) * s;
		const botX = p3.x + (p2.x - p3.x) * s;
		const botY = p3.y + (p2.y - p3.y) * s;
		return {
			x: topX + (botX - topX) * t,
			y: topY + (botY - topY) * t
		};
	}

	const g = (sumX * dy2 - sumY * dx2) / det;
	const h = (dx1 * sumY - dy1 * sumX) / det;

	const a = p1.x - p0.x + g * p1.x;
	const b = p3.x - p0.x + h * p3.x;
	const c = p0.x;

	const d = p1.y - p0.y + g * p1.y;
	const e = p3.y - p0.y + h * p3.y;
	const f = p0.y;

	const denom = g * s + h * t + 1;
	if (Math.abs(denom) < 1e-6) {
		return { x: p0.x, y: p0.y };
	}

	return {
		x: (a * s + b * t + c) / denom,
		y: (d * s + e * t + f) / denom
	};
}
