import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { computeCanvasPoseFromCorners } from './poseProjection';

function projectLocalCorners(
	pos: THREE.Vector3,
	quat: THREE.Quaternion,
	viewW: number,
	viewH: number,
	vFovDeg: number,
	aspectHW: number
) {
	const fy = viewH / 2 / Math.tan((vFovDeg * Math.PI) / 360);
	const hh = 0.5 * aspectHW;
	const local = [
		new THREE.Vector3(-0.5, hh, 0),
		new THREE.Vector3(0.5, hh, 0),
		new THREE.Vector3(0.5, -hh, 0),
		new THREE.Vector3(-0.5, -hh, 0)
	];
	return local.map((v) => {
		const cam = v.clone().applyQuaternion(quat).add(pos);
		const sx = viewW / 2 + (fy * cam.x) / -cam.z;
		const sy = viewH / 2 - (fy * cam.y) / -cam.z;
		return { x: sx / viewW, y: sy / viewH };
	});
}

describe('solvePlanarPoseFromScreenCorners (via computeCanvasPoseFromCorners)', () => {
	const viewW = 1280;
	const viewH = 720;
	const vFovDeg = 50;

	const cases = [
		{ name: 'fronto square', aspect: 1.0, euler: [0, 0, 0], pos: [0.1, -0.05, -2.5] },
		{ name: 'tilted cactus', aspect: 2356 / 1930, euler: [22, -30, 15], pos: [-0.4, 0.25, -3.1] },
		{ name: 'rotated 90deg', aspect: 2356 / 1930, euler: [-18, 25, 92], pos: [0.3, 0.1, -2.2] },
		{ name: 'rotated 180deg', aspect: 1.0, euler: [10, -20, 180], pos: [0.0, 0.0, -2.0] },
		{ name: 'steep 45deg', aspect: 2356 / 1930, euler: [35, 35, -40], pos: [0.5, -0.3, -4.0] }
	];

	for (const tc of cases) {
		it(`recovers exact 6DoF pose for ${tc.name}`, () => {
			const deg2rad = Math.PI / 180;
			const quatTrue = new THREE.Quaternion().setFromEuler(
				new THREE.Euler(
					tc.euler[0] * deg2rad,
					tc.euler[1] * deg2rad,
					tc.euler[2] * deg2rad,
					'YXZ'
				)
			);
			const posTrue = new THREE.Vector3(tc.pos[0], tc.pos[1], tc.pos[2]);
			const normCorners = projectLocalCorners(
				posTrue,
				quatTrue,
				viewW,
				viewH,
				vFovDeg,
				tc.aspect
			);

			const projected = computeCanvasPoseFromCorners(
				tc.name,
				normCorners,
				viewW,
				viewH,
				viewW,
				viewH,
				null,
				vFovDeg,
				tc.aspect
			);

			expect(projected).not.toBeNull();
			expect(projected!.screenPosition.distanceTo(posTrue)).toBeLessThan(1e-3);
			const dot = Math.min(1, Math.abs(projected!.quaternion.dot(quatTrue)));
			const angErrDeg = ((2 * Math.acos(dot)) * 180) / Math.PI;
			expect(angErrDeg).toBeLessThan(0.1);
		});
	}
});
