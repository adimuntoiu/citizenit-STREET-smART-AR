import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { OneEuroPoseFilter, OneEuroScalarFilter } from './oneEuroFilter';

describe('OneEuroScalarFilter & OneEuroPoseFilter', () => {
	it('attenuates high-frequency stationary jitter', () => {
		const f = new OneEuroScalarFilter(1.8, 2.2, 1.0);
		const outputs: number[] = [];
		for (let i = 0; i < 40; i++) {
			const noise = (i % 2 === 0 ? 1 : -1) * 0.05;
			outputs.push(f.filter(noise, 1 / 60));
		}
		const maxAbs = Math.max(...outputs.slice(10).map((v) => Math.abs(v)));
		expect(maxAbs).toBeLessThan(0.02);
	});

	it('tracks fast motion with low lag compared to stationary damping', () => {
		const f = new OneEuroScalarFilter(1.8, 2.2, 1.0);
		let out = 0;
		for (let i = 0; i < 30; i++) {
			const target = i * 0.1; // 6.0 units/s ramp
			out = f.filter(target, 1 / 60);
		}
		const targetFinal = 29 * 0.1;
		expect(Math.abs(out - targetFinal)).toBeLessThan(0.06);
	});

	it('maintains quaternion hemisphere continuity across antipodal flips', () => {
		const pf = new OneEuroPoseFilter();
		const pos = new THREE.Vector3(0, 0, -2);
		const q0 = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, 0.2, 0.3));
		const outPos = new THREE.Vector3();
		const outQuat = new THREE.Quaternion();

		pf.snap(pos, q0, 1.0, outPos, outQuat);

		// Pass antipodal -q0 (represents identical 3D orientation)
		const qNeg = new THREE.Quaternion(-q0.x, -q0.y, -q0.z, -q0.w);
		pf.filter(pos, qNeg, 1.0, 1 / 60, outPos, outQuat);

		expect(Math.abs(outQuat.dot(q0))).toBeCloseTo(1, 5);
		expect(outQuat.dot(q0)).toBeGreaterThan(0.99);
	});
});
