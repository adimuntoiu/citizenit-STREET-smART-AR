import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import type { LandmarkCorrespondence } from '../manifest/types';
import {
	buildNormalizedModelHierarchy,
	updatePlacementOnRoot
} from './modelNormalization';
import {
	applyLandmarkMatrixOnRoot,
	evaluatePhotoModeLandmarks,
	projectNormalizedPointToQuad,
	solveLandmarkAlignment,
	toGltfPoint
} from './landmarkAlignment';

const CACTUS_IMAGE_SIZE: [number, number] = [1930, 2356];

const CACTUS_LANDMARKS: LandmarkCorrespondence[] = [
	{ name: 'left_finger', pixel: [219, 1197], model: [-0.949103, -0.061491, -0.134318] },
	{ name: 'right_finger', pixel: [1726, 1368], model: [0.949268, -0.063549, -0.251032] },
	{ name: 'finger_left', pixel: [710, 450], model: [-0.225978, -0.002409, 0.713568] },
	{ name: 'finger_middle', pixel: [928, 382], model: [0.087939, 0.002438, 0.765345] },
	{ name: 'finger_right', pixel: [1120, 489], model: [0.371853, -0.003051, 0.632002] },
	{ name: 'head_top', pixel: [837, 646], model: [-0.050439, 0.021616, 0.485373] },
	{ name: 'foot', pixel: [575, 1813], model: [-0.261532, -0.240818, -0.764302] },
	{ name: 'book_bottom_right', pixel: [1353, 1836], model: [0.718815, 0.240387, -0.690634] },
	{ name: 'book_bottom_left', pixel: [1520, 1773], model: [0.718329, -0.033866, -0.691794] }
];

describe('landmarkAlignment', () => {
	it('converts Blender Z-up coordinates to glTF Y-up', () => {
		expect(toGltfPoint([1, 2, 3], 'blenderZUp')).toEqual([1, 3, -2]);
		expect(toGltfPoint([1, 2, 3], 'gltfYUp')).toEqual([1, 2, 3]);
	});

	it('recovers synthetic rigid/affine correspondences with near-zero error', () => {
		const W = 1000;
		const H = 1200;
		const Z_ar = 2.2;
		const synthModels: [number, number, number][] = [
			[-0.8, 0.0, 0.1],
			[0.8, 0.0, 0.1],
			[0.0, 0.0, 0.8],
			[0.0, 0.0, -0.8],
			[0.4, -0.2, 0.3],
			[-0.4, 0.2, -0.3]
		];
		const landmarks: LandmarkCorrespondence[] = synthModels.map((m, i) => {
			const [gx, gy, gz] = toGltfPoint(m, 'blenderZUp');
			const xc = 0.4 * gx + 0.02;
			const yc = 0.4 * gy - 0.01;
			const zc = 0.4 * (gz + 0.25);
			const denom = 1 - zc / Z_ar;
			const u = xc / denom;
			const v = yc / denom;
			return {
				name: `pt_${i}`,
				model: m,
				pixel: [u * W + W / 2, -v * W + H / 2]
			};
		});

		const solved = solveLandmarkAlignment({
			imageSize: [W, H],
			landmarks,
			axisConvention: 'blenderZUp',
			cameraDistance: Z_ar
		});

		expect(solved.rmsePx).toBeLessThan(0.05);
		expect(solved.matrix.determinant()).toBeGreaterThan(0);
	});

	it('solves real cactus landmarks with positive determinant and much lower RMSE than Photo Fit', () => {
		const geo = new THREE.BoxGeometry(1.903695, 1.536462, 0.498759);
		const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
		const group = new THREE.Group();
		group.add(mesh);

		const spec = {
			url: '/demo/models/cactus.glb',
			mode: 'overlay' as const,
			fitDimension: 'width' as const,
			fitFraction: 0.83,
			offset: [-0.041, 0.032, 0] as [number, number, number],
			pivot: 'front' as const,
			axisConvention: 'yUp' as const
		};
		const root = buildNormalizedModelHierarchy(group, spec);

		const photoEval = evaluatePhotoModeLandmarks({
			root,
			spec,
			imageSize: CACTUS_IMAGE_SIZE,
			landmarks: CACTUS_LANDMARKS,
			axisConvention: 'blenderZUp',
			cameraDistance: 2.2
		});

		const solved = solveLandmarkAlignment({
			imageSize: CACTUS_IMAGE_SIZE,
			landmarks: CACTUS_LANDMARKS,
			axisConvention: 'blenderZUp',
			rawMin: root.userData.rawMin,
			cameraDistance: 2.2
		});

		expect(solved.matrix.determinant()).toBeGreaterThan(0);
		expect(solved.rmsePx).toBeLessThan(42);
		expect(photoEval.rmsePx / solved.rmsePx).toBeGreaterThan(2.5);
	});

	it('round-trips applyLandmarkMatrixOnRoot -> updatePlacementOnRoot cleanly', () => {
		const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 0.5), new THREE.MeshBasicMaterial());
		const group = new THREE.Group();
		group.add(mesh);
		const root = buildNormalizedModelHierarchy(group, { url: '/demo/models/cactus.glb' });
		const placementGroup = root.userData.placementGroup as THREE.Group;

		const solved = solveLandmarkAlignment({
			imageSize: CACTUS_IMAGE_SIZE,
			landmarks: CACTUS_LANDMARKS
		});
		applyLandmarkMatrixOnRoot(root, solved.matrix);
		expect(placementGroup.matrixAutoUpdate).toBe(false);

		updatePlacementOnRoot(root, { url: '/demo/models/cactus.glb', offset: [0.1, 0.2, 0] });
		expect(placementGroup.matrixAutoUpdate).toBe(true);
		expect(placementGroup.position.x).toBeCloseTo(0.1, 4);
		expect(placementGroup.position.y).toBeCloseTo(0.2, 4);
	});

	it('maps unit-square corners accurately through projectNormalizedPointToQuad', () => {
		const quad = [
			{ x: 100, y: 50 },
			{ x: 500, y: 70 },
			{ x: 520, y: 650 },
			{ x: 80, y: 620 }
		];
		expect(projectNormalizedPointToQuad(0, 0, quad).x).toBeCloseTo(100, 3);
		expect(projectNormalizedPointToQuad(1, 0, quad).x).toBeCloseTo(500, 3);
		expect(projectNormalizedPointToQuad(1, 1, quad).y).toBeCloseTo(650, 3);
		expect(projectNormalizedPointToQuad(0, 1, quad).y).toBeCloseTo(620, 3);
	});
});
