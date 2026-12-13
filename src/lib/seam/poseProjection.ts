import * as THREE from 'three';
import type { Point, Pose6DoF } from '../types';

export interface ProjectedCanvasPose {
	id: string;
	position: THREE.Vector3;
	screenPosition: THREE.Vector3;
	quaternion: THREE.Quaternion;
	scale: number;
	avgWidthPx: number;
	avgHeightPx: number;
	spanPx: number;
	depthCanvasUnits: number;
	vFovDeg: number;
	aspectRatio: number;
}

export interface SolvedPlanarPose {
	position: THREE.Vector3;
	quaternion: THREE.Quaternion;
	depth: number;
}

/**
 * Recovers exact 6DoF camera-space pose (`1.0` unit = `1.0` canvas width, `-Z` forward)
 * directly from screen-space `[TL, TR, BR, BL]` quad corners using a closed-form
 * planar homography decomposition.
 */
export function solvePlanarPoseFromScreenCorners(
	pts: Point[],
	viewWidth: number,
	viewHeight: number,
	vFovDeg = 50,
	refAspectHW = 1.0
): SolvedPlanarPose | null {
	if (pts.length !== 4 || viewWidth <= 0 || viewHeight <= 0) {
		return null;
	}

	// Verify positive signed area in screen coords (x right, y down) for non-mirrored CW quad
	let signedArea2 = 0;
	for (let i = 0; i < 4; i++) {
		const a = pts[i];
		const b = pts[(i + 1) % 4];
		signedArea2 += a.x * b.y - b.x * a.y;
	}
	if (signedArea2 <= 1e-2) {
		return null;
	}

	const fy = viewHeight / 2 / Math.tan((vFovDeg * Math.PI) / 360);
	const fx = fy;
	const cx = viewWidth / 2;
	const cy = viewHeight / 2;
	const safeAspect = Math.max(0.1, refAspectHW);

	// Normalized camera-plane coordinates (x_n right, y_n up)
	const [x0, y0] = [(pts[0].x - cx) / fx, -(pts[0].y - cy) / fy];
	const [x1, y1] = [(pts[1].x - cx) / fx, -(pts[1].y - cy) / fy];
	const [x2, y2] = [(pts[2].x - cx) / fx, -(pts[2].y - cy) / fy];
	const [x3, y3] = [(pts[3].x - cx) / fx, -(pts[3].y - cy) / fy];

	// Homography H_st mapping unit square (s, t) in [0,1]^2 -> (x_n, y_n)
	const dx1 = x1 - x2;
	const dx2 = x3 - x2;
	const sx = x0 - x1 + x2 - x3;
	const dy1 = y1 - y2;
	const dy2 = y3 - y2;
	const sy = y0 - y1 + y2 - y3;
	const det = dx1 * dy2 - dx2 * dy1;

	let g = 0;
	let h = 0;
	if (Math.abs(det) >= 1e-10) {
		g = (sx * dy2 - sy * dx2) / det;
		h = (dx1 * sy - dy1 * sx) / det;
	}

	const a11 = x1 - x0 + g * x1;
	const a12 = x3 - x0 + h * x3;
	const a13 = x0;
	const a21 = y1 - y0 + g * y1;
	const a22 = y3 - y0 + h * y3;
	const a23 = y0;

	// Multiply on the right by M_xy_to_st = [[1, 0, 0.5], [0, -1/safeAspect, 0.5], [0, 0, 1]]
	// and negate row 2 for Three.js camera -Z forward convention
	const invAsp = -1 / safeAspect;
	let h10 = a11;
	let h11 = a12 * invAsp;
	let h12 = 0.5 * a11 + 0.5 * a12 + a13;

	let h20 = a21;
	let h21 = a22 * invAsp;
	let h22 = 0.5 * a21 + 0.5 * a22 + a23;

	let h30 = -g;
	let h31 = -(h * invAsp);
	let h32 = -(0.5 * g + 0.5 * h + 1);

	if (h32 > 0) {
		h10 = -h10;
		h11 = -h11;
		h12 = -h12;
		h20 = -h20;
		h21 = -h21;
		h22 = -h22;
		h30 = -h30;
		h31 = -h31;
		h32 = -h32;
	}

	const n1 = Math.hypot(h10, h20, h30);
	const n2 = Math.hypot(h11, h21, h31);
	if (n1 < 1e-8 || n2 < 1e-8) return null;

	const lam = 2 / (n1 + n2);
	const r1 = new THREE.Vector3(h10 * lam, h20 * lam, h30 * lam);
	const r2 = new THREE.Vector3(h11 * lam, h21 * lam, h31 * lam);
	const t = new THREE.Vector3(h12 * lam, h22 * lam, h32 * lam);

	if (!Number.isFinite(t.x) || !Number.isFinite(t.y) || !Number.isFinite(t.z)) {
		return null;
	}
	if (t.z > -0.25 || t.z < -20) {
		return null;
	}

	// Symmetric Gram-Schmidt orthonormalization onto closest proper SO(3) rotation
	const u1 = r1.clone().normalize();
	const u2 = r2.clone().addScaledVector(u1, -u1.dot(r2)).normalize();

	const v2 = r2.clone().normalize();
	const v1 = r1.clone().addScaledVector(v2, -v2.dot(r1)).normalize();

	const r1Sym = u1.clone().add(v1).normalize();
	const r2Sym = u2.clone().add(v2);
	r2Sym.addScaledVector(r1Sym, -r1Sym.dot(r2Sym)).normalize();
	const r3Sym = new THREE.Vector3().crossVectors(r1Sym, r2Sym).normalize();

	if (r3Sym.z <= 0.1) {
		return null;
	}

	const rotMat = new THREE.Matrix4().makeBasis(r1Sym, r2Sym, r3Sym);
	const quaternion = new THREE.Quaternion().setFromRotationMatrix(rotMat).normalize();

	return {
		position: t,
		quaternion,
		depth: -t.z
	};
}

/**
 * Projects a detected 4-corner quad from normalized video coordinates into the Three.js camera frame
 * where 1.0 unit equals 1.0 canvas width, +X is canvas right, +Y is canvas up, and +Z points toward the viewer.
 */
export function computeCanvasPoseFromCorners(
	id: string,
	ptsRaw: Point[],
	videoWidth: number,
	videoHeight: number,
	viewWidth: number,
	viewHeight: number,
	pose?: Pose6DoF | null,
	vFovDeg = 50,
	refAspectHW = 1.0
): ProjectedCanvasPose | null {
	if (ptsRaw.length !== 4 || !videoWidth || !videoHeight || !viewWidth || !viewHeight) {
		return null;
	}

	const coverScale = Math.max(viewWidth / videoWidth, viewHeight / videoHeight);
	const offsetX = (videoWidth * coverScale - viewWidth) / 2;
	const offsetY = (videoHeight * coverScale - viewHeight) / 2;

	const pts = ptsRaw.map((p) => ({
		x: p.x * videoWidth * coverScale - offsetX,
		y: p.y * videoHeight * coverScale - offsetY
	}));

	const [p0, p1, p2, p3] = pts;
	const cx = (p0.x + p1.x + p2.x + p3.x) / 4;
	const cy = (p0.y + p1.y + p2.y + p3.y) / 4;

	const topW = Math.hypot(p1.x - p0.x, p1.y - p0.y);
	const botW = Math.hypot(p2.x - p3.x, p2.y - p3.y);
	const leftH = Math.hypot(p3.x - p0.x, p3.y - p0.y);
	const rightH = Math.hypot(p2.x - p1.x, p2.y - p1.y);

	const avgW = (topW + botW) / 2;
	const avgH = (leftH + rightH) / 2;
	const span = Math.max(avgW, avgH);

	if (span < 20) {
		return null;
	}

	const safeAspectHW = Math.max(0.1, refAspectHW);
	const unitWidthPx = Math.max(avgW, avgH / safeAspectHW);

	const vFovRad = (vFovDeg * Math.PI) / 180;
	const fy = viewHeight / 2 / Math.tan(vFovRad / 2);
	const fx = fy;

	let Z = Math.max(0.35, Math.min(18.0, (fy * 1.0) / unitWidthPx));
	const X = ((cx - viewWidth / 2) * Z) / fx;
	const Y = -((cy - viewHeight / 2) * Z) / fy;
	let scale = (Z * unitWidthPx) / fy;

	let quaternion = new THREE.Quaternion();
	let screenPosition = new THREE.Vector3(X, Y, -Z);

	if (pose && Array.isArray(pose.quaternion) && pose.quaternion.length === 4) {
		const [qx, qy, qz, qw] = pose.quaternion;
		quaternion.set(qx, qy, qz, qw).normalize();
	} else {
		const solved = solvePlanarPoseFromScreenCorners(
			pts,
			viewWidth,
			viewHeight,
			vFovDeg,
			safeAspectHW
		);
		if (solved) {
			quaternion = solved.quaternion;
			screenPosition = solved.position;
			Z = solved.depth;
			scale = 1.0;
		} else {
			const roll = Math.atan2(p1.y - p0.y, p1.x - p0.x);
			const pitch = Math.atan2(botW - topW, unitWidthPx) * 1.5;
			const yaw = Math.atan2(rightH - leftH, unitWidthPx * safeAspectHW) * 1.5;
			quaternion.setFromEuler(new THREE.Euler(pitch, yaw, -roll, 'YXZ'));
		}
	}

	const position =
		pose && Array.isArray(pose.position) && pose.position.length === 3
			? new THREE.Vector3(pose.position[0], pose.position[1], pose.position[2])
			: screenPosition.clone();

	return {
		id,
		position,
		screenPosition,
		quaternion,
		scale,
		avgWidthPx: avgW,
		avgHeightPx: avgH,
		spanPx: span,
		depthCanvasUnits: Z,
		vFovDeg,
		aspectRatio: avgH > 0 ? avgW / avgH : 1
	};
}
