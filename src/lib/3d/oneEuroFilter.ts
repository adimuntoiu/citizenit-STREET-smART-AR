import * as THREE from 'three';

function smoothingFactor(dtSec: number, cutoffHz: number): number {
	const r = 2 * Math.PI * cutoffHz * dtSec;
	return r / (r + 1);
}

/**
 * Velocity-adaptive 1-Euro low-pass scalar filter:
 * strongly damps micro-jitter when stationary while opening cutoff during fast motion.
 */
export class OneEuroScalarFilter {
	private initialized = false;
	private xPrev = 0;
	private dxPrev = 0;

	constructor(
		private readonly minCutoff = 1.8,
		private readonly beta = 1.8,
		private readonly dCutoff = 1.0
	) {}

	reset(): void {
		this.initialized = false;
		this.xPrev = 0;
		this.dxPrev = 0;
	}

	snap(value: number): number {
		this.initialized = true;
		this.xPrev = value;
		this.dxPrev = 0;
		return value;
	}

	filter(value: number, dtSec: number): number {
		if (!this.initialized || dtSec <= 0) {
			return this.snap(value);
		}
		const dt = Math.max(1 / 240, Math.min(0.25, dtSec));
		const dx = (value - this.xPrev) / dt;
		const aD = smoothingFactor(dt, this.dCutoff);
		const edx = this.dxPrev + aD * (dx - this.dxPrev);

		const cutoff = this.minCutoff + this.beta * Math.abs(edx);
		const a = smoothingFactor(dt, cutoff);
		const x = this.xPrev + a * (value - this.xPrev);

		this.xPrev = x;
		this.dxPrev = edx;
		return x;
	}
}

/**
 * 6DoF + scale One-Euro pose filter with hemisphere-safe SLERP rotation smoothing.
 */
export class OneEuroPoseFilter {
	private fx = new OneEuroScalarFilter(1.8, 2.2, 1.0);
	private fy = new OneEuroScalarFilter(1.8, 2.2, 1.0);
	private fz = new OneEuroScalarFilter(1.8, 2.2, 1.0);
	private fs = new OneEuroScalarFilter(2.0, 1.8, 1.0);

	private qInitialized = false;
	private qPrev = new THREE.Quaternion();
	private angVelPrev = 0;
	private readonly qMinCutoff = 2.0;
	private readonly qBeta = 2.6;
	private readonly qDCutoff = 1.0;
	private readonly tmpQuat = new THREE.Quaternion();

	reset(): void {
		this.fx.reset();
		this.fy.reset();
		this.fz.reset();
		this.fs.reset();
		this.qInitialized = false;
		this.qPrev.identity();
		this.angVelPrev = 0;
	}

	snap(
		pos: THREE.Vector3,
		quat: THREE.Quaternion,
		scale: number,
		outPos?: THREE.Vector3,
		outQuat?: THREE.Quaternion
	): number {
		this.fx.snap(pos.x);
		this.fy.snap(pos.y);
		this.fz.snap(pos.z);
		this.fs.snap(scale);
		this.qPrev.copy(quat).normalize();
		this.angVelPrev = 0;
		this.qInitialized = true;

		if (outPos) outPos.copy(pos);
		if (outQuat) outQuat.copy(this.qPrev);
		return scale;
	}

	filter(
		targetPos: THREE.Vector3,
		targetQuat: THREE.Quaternion,
		targetScale: number,
		dtSec: number,
		outPos: THREE.Vector3,
		outQuat: THREE.Quaternion
	): number {
		if (!this.qInitialized || dtSec <= 0) {
			return this.snap(targetPos, targetQuat, targetScale, outPos, outQuat);
		}

		const dt = Math.max(1 / 240, Math.min(0.25, dtSec));

		outPos.set(
			this.fx.filter(targetPos.x, dt),
			this.fy.filter(targetPos.y, dt),
			this.fz.filter(targetPos.z, dt)
		);

		this.tmpQuat.copy(targetQuat).normalize();
		if (this.qPrev.dot(this.tmpQuat) < 0) {
			this.tmpQuat.set(
				-this.tmpQuat.x,
				-this.tmpQuat.y,
				-this.tmpQuat.z,
				-this.tmpQuat.w
			);
		}

		const dot = Math.max(0, Math.min(1, this.qPrev.dot(this.tmpQuat)));
		const angRad = 2 * Math.acos(dot);
		const angVel = angRad / dt;
		const aD = smoothingFactor(dt, this.qDCutoff);
		this.angVelPrev = this.angVelPrev + aD * (angVel - this.angVelPrev);

		const qCutoff = this.qMinCutoff + this.qBeta * Math.abs(this.angVelPrev);
		const aQ = smoothingFactor(dt, qCutoff);
		this.qPrev.slerp(this.tmpQuat, aQ).normalize();
		outQuat.copy(this.qPrev);

		return this.fs.filter(targetScale, dt);
	}
}
