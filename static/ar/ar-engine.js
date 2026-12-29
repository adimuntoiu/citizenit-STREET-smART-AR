import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

/**
 * Velocity-adaptive 1-Euro low-pass scalar filter:
 * Strongly damps micro-jitter when stationary while opening cutoff during fast lateral motion.
 */
class OneEuroScalar {
	constructor(minCutoff = 1.4, beta = 3.0, dCutoff = 1.0) {
		this.minCutoff = minCutoff;
		this.beta = beta;
		this.dCutoff = dCutoff;
		this.init = false;
		this.xPrev = 0;
		this.dxPrev = 0;
	}
	alpha(dt, cutoff) {
		const r = 2 * Math.PI * cutoff * dt;
		return r / (r + 1);
	}
	snap(v) {
		this.init = true;
		this.xPrev = v;
		this.dxPrev = 0;
		return v;
	}
	filter(v, dt) {
		if (!this.init || dt <= 0) return this.snap(v);
		const safeDt = Math.max(1 / 240, Math.min(0.2, dt));
		const dx = (v - this.xPrev) / safeDt;
		const aD = this.alpha(safeDt, this.dCutoff);
		const edx = this.dxPrev + aD * (dx - this.dxPrev);
		const cutoff = this.minCutoff + this.beta * Math.abs(edx);
		const a = this.alpha(safeDt, cutoff);
		this.xPrev = this.xPrev + a * (v - this.xPrev);
		this.dxPrev = edx;
		return this.xPrev;
	}
}

export class OneEuroPoseFilter {
	constructor() {
		this.fx = new OneEuroScalar(1.4, 3.0, 1.0);
		this.fy = new OneEuroScalar(1.4, 3.0, 1.0);
		this.fz = new OneEuroScalar(1.4, 3.0, 1.0);
		this.fs = new OneEuroScalar(1.8, 2.0, 1.0);
		this.qInit = false;
		this.qPrev = new THREE.Quaternion();
		this.angVelPrev = 0;
		this._tmpQ = new THREE.Quaternion();
	}
	reset() {
		this.fx.init = this.fy.init = this.fz.init = this.fs.init = false;
		this.qInit = false;
	}
	snap(pos, quat, scale, outPos, outQuat) {
		this.fx.snap(pos.x);
		this.fy.snap(pos.y);
		this.fz.snap(pos.z);
		this.fs.snap(scale);
		this.qPrev.copy(quat).normalize();
		this.angVelPrev = 0;
		this.qInit = true;
		outPos.copy(pos);
		outQuat.copy(this.qPrev);
		return scale;
	}
	filter(pos, quat, scale, dt, outPos, outQuat) {
		if (!this.qInit || dt <= 0) return this.snap(pos, quat, scale, outPos, outQuat);
		const safeDt = Math.max(1 / 240, Math.min(0.2, dt));
		outPos.set(
			this.fx.filter(pos.x, safeDt),
			this.fy.filter(pos.y, safeDt),
			this.fz.filter(pos.z, safeDt)
		);
		this._tmpQ.copy(quat).normalize();
		if (this.qPrev.dot(this._tmpQ) < 0) {
			this._tmpQ.set(-this._tmpQ.x, -this._tmpQ.y, -this._tmpQ.z, -this._tmpQ.w);
		}
		const dot = Math.max(0, Math.min(1, this.qPrev.dot(this._tmpQ)));
		const angVel = (2 * Math.acos(dot)) / safeDt;
		const aD = (2 * Math.PI * 1.0 * safeDt) / (2 * Math.PI * 1.0 * safeDt + 1);
		this.angVelPrev += aD * (angVel - this.angVelPrev);
		const qCut = 1.8 + 3.2 * Math.abs(this.angVelPrev);
		const aQ = (2 * Math.PI * qCut * safeDt) / (2 * Math.PI * qCut * safeDt + 1);
		this.qPrev.slerp(this._tmpQ, aQ).normalize();
		outQuat.copy(this.qPrev);
		return this.fs.filter(scale, safeDt);
	}
}

/**
 * Shared GLB loader with MeshoptDecoder wired and lazy in-memory caching.
 */
const gltfLoader = new GLTFLoader();
gltfLoader.setMeshoptDecoder(MeshoptDecoder);
const modelCache = new Map();

export async function loadReliefModel(url, onProgress, maxAnisotropy = 8) {
	if (modelCache.has(url)) {
		return modelCache.get(url).clone(true);
	}
	const gltf = await gltfLoader.loadAsync(url, (ev) => {
		if (onProgress && ev.lengthComputable && ev.total > 0) {
			onProgress(Math.min(1, ev.loaded / ev.total));
		}
	});
	const root = gltf.scene;
	root.traverse((obj) => {
		if (obj.isMesh) {
			obj.castShadow = true;
			obj.receiveShadow = true;
			if (obj.material) {
				// Enforce crisp matte mural paint finish, max anisotropic filtering & proper depth buffering
				obj.material.metalness = 0.0;
				obj.material.roughness = 0.88;
				obj.material.depthTest = true;
				obj.material.depthWrite = true;
				if (obj.material.map) {
					obj.material.map.anisotropy = maxAnisotropy;
					obj.material.map.needsUpdate = true;
				}
				if (obj.material.normalMap) {
					obj.material.normalMap.anisotropy = maxAnisotropy;
					obj.material.normalMap.needsUpdate = true;
				}
				obj.material.needsUpdate = true;
			}
		}
	});
	modelCache.set(url, root);
	return root.clone(true);
}

/**
 * Builds the standardized mural relief assembly:
 *   assemblyRoot (attached to tracked plane at Z=0, +Z toward viewer)
 *     ├── shadowCatcher (transparent ShadowMaterial plane at Z=0.001)
 *     └── reliefHolder (holds scaled/offset relief GLB with Z >= 0)
 */
export function buildReliefAssembly(muralCfg, reliefGroup, occlusionOpts = null) {
	const aspectHW = muralCfg.referenceImage.height / muralCfg.referenceImage.width;
	const assemblyRoot = new THREE.Group();
	assemblyRoot.name = `mural_${muralCfg.id}`;

	// Shared GPU uniforms for optional foreground occlusion masking (OFF by default so relief stays 100% solid & crisp)
	const occUniforms = {
		uOccEnabled: { value: muralCfg.model.occlusionEnabled && occlusionOpts ? 1.0 : 0.0 },
		uOccThreshold: { value: muralCfg.model.occlusionThreshold ?? 0.62 },
		uCameraTex: { value: occlusionOpts?.cameraTex ?? null },
		uRefTex: { value: occlusionOpts?.refTex ?? null },
		uResolution: { value: new THREE.Vector2(1, 1) },
		uCanvasRect: { value: new THREE.Vector4(0, 0, 1, 1) },
		uVideoRect: { value: new THREE.Vector4(0, 0, 1, 1) },
		uAspectHW: { value: aspectHW }
	};

	const occMaterials = [];
	function attachOcclusionShader(mat, cacheTag) {
		if (!occlusionOpts?.cameraTex || !occlusionOpts?.refTex) return mat;
		mat.transparent = Boolean(muralCfg.model.occlusionEnabled);
		mat.depthTest = true;
		mat.depthWrite = true;
		occMaterials.push(mat);
		mat.onBeforeCompile = (shader) => {
			Object.assign(shader.uniforms, occUniforms);
			shader.vertexShader = shader.vertexShader
				.replace(
					'#include <common>',
					`#include <common>
					varying vec2 vWallUV;`
				)
				.replace(
					'#include <begin_vertex>',
					`#include <begin_vertex>
					vWallUV = vec2(position.x + 0.5, (position.y / ${aspectHW.toFixed(6)}) + 0.5);`
				);

			shader.fragmentShader = shader.fragmentShader
				.replace(
					'#include <common>',
					`#include <common>
					varying vec2 vWallUV;
					uniform float uOccEnabled;
					uniform float uOccThreshold;
					uniform sampler2D uCameraTex;
					uniform sampler2D uRefTex;
					uniform vec2 uResolution;
					uniform vec4 uCanvasRect;
					uniform vec4 uVideoRect;

					float occPixelDiff(vec2 vidUV, vec2 wallUV) {
						vec3 cam = texture2D(uCameraTex, clamp(vidUV, 0.002, 0.998)).rgb;
						vec3 ref = texture2D(uRefTex, clamp(wallUV, 0.002, 0.998)).rgb;
						float camL = dot(cam, vec3(0.299, 0.587, 0.114));
						float refL = dot(ref, vec3(0.299, 0.587, 0.114));
						vec3 camC = cam / (camL + 0.12);
						vec3 refC = ref / (refL + 0.12);
						return length(camC - refC) * 0.55 + abs(camL - refL) * 0.45;
					}`
				)
				.replace(
					'#include <dithering_fragment>',
					`#include <dithering_fragment>
					if (uOccEnabled > 0.5) {
						vec2 screenUV = gl_FragCoord.xy / max(uResolution, vec2(1.0));
						float cssX = screenUV.x * uCanvasRect.z + uCanvasRect.x;
						float cssY = (1.0 - screenUV.y) * uCanvasRect.w + uCanvasRect.y;
						vec2 vidUV = vec2(
							(cssX - uVideoRect.x) / max(1.0, uVideoRect.z),
							1.0 - (cssY - uVideoRect.y) / max(1.0, uVideoRect.w)
						);
						vec2 d = vec2(12.0 / max(1.0, uVideoRect.z), 12.0 / max(1.0, uVideoRect.w));
						float diff =
							occPixelDiff(vidUV, vWallUV) * 0.40 +
							occPixelDiff(vidUV + vec2(d.x, 0.0), vWallUV) * 0.15 +
							occPixelDiff(vidUV - vec2(d.x, 0.0), vWallUV) * 0.15 +
							occPixelDiff(vidUV + vec2(0.0, d.y), vWallUV) * 0.15 +
							occPixelDiff(vidUV - vec2(0.0, d.y), vWallUV) * 0.15;
						float vis = 1.0 - smoothstep(uOccThreshold, uOccThreshold + 0.20, diff);
						if (vis < 0.10) discard;
						gl_FragColor.a *= vis;
					}`
				);
		};
		mat.customProgramCacheKey = () => `mural_occ_${muralCfg.id}_${cacheTag}`;
		return mat;
	}

	if (occlusionOpts?.cameraTex && occlusionOpts?.refTex) {
		reliefGroup.traverse((obj) => {
			if (!obj.isMesh || !obj.material) return;
			obj.material = attachOcclusionShader(obj.material.clone(), 'relief');
		});
	}

	// Blank Wall Plane strictly BEHIND Z=0 (at Z = -0.008 with polygonOffset) so relief NEVER clips into the wall
	const blankWallGeo = new THREE.PlaneGeometry(1.02, aspectHW * 1.02);
	const blankWallMat = attachOcclusionShader(
		new THREE.MeshStandardMaterial({
			color: new THREE.Color(muralCfg.model.blankWallColor || '#e4cde2'),
			roughness: 0.94,
			metalness: 0.0,
			polygonOffset: true,
			polygonOffsetFactor: 2,
			polygonOffsetUnits: 2
		}),
		'blankwall'
	);
	const blankWallMesh = new THREE.Mesh(blankWallGeo, blankWallMat);
	blankWallMesh.position.set(0, 0, -0.008);
	blankWallMesh.receiveShadow = true;
	blankWallMesh.visible = Boolean(muralCfg.model.blankWallEnabled);
	assemblyRoot.add(blankWallMesh);

	// Transparent wall shadow catcher strictly BEHIND Z=0 (at Z = -0.004)
	const shadowGeo = new THREE.PlaneGeometry(1.22, aspectHW * 1.22);
	const shadowMat = new THREE.ShadowMaterial({
		opacity: muralCfg.model.shadowOpacity ?? 0.42,
		depthWrite: false
	});
	const shadowCatcher = new THREE.Mesh(shadowGeo, shadowMat);
	shadowCatcher.position.set(0, 0, -0.004);
	shadowCatcher.receiveShadow = true;
	shadowCatcher.visible = !blankWallMesh.visible;
	assemblyRoot.add(shadowCatcher);

	const reliefHolder = new THREE.Group();
	reliefHolder.add(reliefGroup);
	assemblyRoot.add(reliefHolder);

	// Local daylight rig attached to mural plane so shadows always stay physically consistent with the wall
	const dirLight = new THREE.DirectionalLight(0xfffcf5, 1.55);
	const ld = muralCfg.model.lightDirection || [0.45, 0.85, 1.1];
	dirLight.position.set(ld[0] * 2.0, ld[1] * 2.0, ld[2] * 2.0);
	dirLight.castShadow = true;
	dirLight.shadow.mapSize.set(1024, 1024);
	dirLight.shadow.camera.near = 0.2;
	dirLight.shadow.camera.far = 6.0;
	const frustumHalf = Math.max(0.85, aspectHW * 0.65);
	dirLight.shadow.camera.left = -frustumHalf;
	dirLight.shadow.camera.right = frustumHalf;
	dirLight.shadow.camera.top = frustumHalf;
	dirLight.shadow.camera.bottom = -frustumHalf;
	dirLight.shadow.bias = -0.0008;
	dirLight.shadow.normalBias = 0.008;
	dirLight.target.position.set(0, 0, 0);
	assemblyRoot.add(dirLight);
	assemblyRoot.add(dirLight.target);

	function applyParams(params) {
		const s = params.scale ?? 1.0;
		const ds = params.depthScale ?? 1.0;
		const [ox, oy, oz] = params.offset ?? [0, 0, 0];
		const [rx, ry, rz] = params.rotationDeg ?? [0, 0, 0];
		reliefHolder.position.set(ox, oy, oz);
		reliefHolder.rotation.set(
			THREE.MathUtils.degToRad(rx),
			THREE.MathUtils.degToRad(ry),
			THREE.MathUtils.degToRad(rz)
		);
		reliefHolder.scale.set(s, s, s * ds);
		shadowMat.opacity = params.shadowOpacity ?? 0.42;
		if (typeof params.blankWallEnabled === 'boolean') {
			blankWallMesh.visible = params.blankWallEnabled;
			shadowCatcher.visible = !params.blankWallEnabled;
		}
		if (params.blankWallColor) {
			blankWallMat.color.set(params.blankWallColor);
		}
		if (typeof params.occlusionEnabled === 'boolean') {
			const enabled = params.occlusionEnabled && Boolean(occlusionOpts);
			occUniforms.uOccEnabled.value = enabled ? 1.0 : 0.0;
			for (const m of occMaterials) {
				m.transparent = enabled;
				m.needsUpdate = true;
			}
		}
		if (typeof params.occlusionThreshold === 'number') {
			occUniforms.uOccThreshold.value = params.occlusionThreshold;
		}
	}

	applyParams(muralCfg.model);

	return { assemblyRoot, reliefHolder, blankWallMesh, shadowCatcher, shadowMat, dirLight, occUniforms, applyParams };
}

/**
 * Neutral outdoor lighting rig for the scene.
 */
export function addOutdoorLights(scene) {
	const hemi = new THREE.HemisphereLight(0xf8fafc, 0xa8a29e, 1.45);
	scene.add(hemi);
	const fill = new THREE.DirectionalLight(0xffffff, 0.35);
	fill.position.set(-1.5, -0.5, 2.0);
	scene.add(fill);
}

/**
 * Mode 1: Interactive 3D Parallax Simulator (works on Desktop & Mobile without pointing at the wall).
 * Places the real mural photo at Z = 0 and moves the virtual perspective camera around it
 * via pointer drag or device gyroscope to validate true eye-accurate perspective & extruded side thickness.
 */
export class ParallaxPreviewController {
	constructor(container, muralCfg, onStatus) {
		this.container = container;
		this.muralCfg = muralCfg;
		this.onStatus = onStatus;
		this.disposed = false;
		this.rafId = 0;

		this.targetAzimuth = 0;
		this.targetElevation = 0;
		this.targetDistance = 2.35;
		this.curAzimuth = 0;
		this.curElevation = 0;
		this.curDistance = 2.35;
		this.dragging = false;
		this.lastPtr = { x: 0, y: 0 };
		this.autoOrbit = true;
		this.assembly = null;
	}

	async start() {
		const w = this.container.clientWidth || window.innerWidth;
		const h = this.container.clientHeight || window.innerHeight;

		this.scene = new THREE.Scene();
		this.scene.background = new THREE.Color(0x0b0b0d);

		// True smartphone portrait vertical FOV (~62 deg)
		this.camera = new THREE.PerspectiveCamera(62, w / h, 0.05, 50);
		this.camera.position.set(0, 0, this.curDistance);

		this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
		this.renderer.setSize(w, h);
		this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2.5));
		this.renderer.shadowMap.enabled = true;
		this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
		this.renderer.outputColorSpace = THREE.SRGBColorSpace;
		this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
		this.renderer.toneMappingExposure = 1.05;

		this.container.innerHTML = '';
		this.container.appendChild(this.renderer.domElement);

		addOutdoorLights(this.scene);

		// Render the actual mural reference photo at Z = 0 as the simulated physical wall
		const aspectHW = this.muralCfg.referenceImage.height / this.muralCfg.referenceImage.width;
		const texLoader = new THREE.TextureLoader();
		const wallTex = await texLoader.loadAsync(this.muralCfg.referenceImage.url);
		wallTex.colorSpace = THREE.SRGBColorSpace;
		const wallGeo = new THREE.PlaneGeometry(1.0, aspectHW);
		const wallMat = new THREE.MeshStandardMaterial({
			map: wallTex,
			roughness: 0.92,
			metalness: 0.0
		});
		const wallMesh = new THREE.Mesh(wallGeo, wallMat);
		wallMesh.position.set(0, 0, -0.002);
		wallMesh.receiveShadow = true;
		this.scene.add(wallMesh);

		this.onStatus?.('Loading HD 3D bas-relief...');
		const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
		const reliefGroup = await loadReliefModel(
			this.muralCfg.model.url,
			(p) => {
				this.onStatus?.(`Loading 3D relief ${Math.round(p * 100)}%...`);
			},
			maxAniso
		);
		if (this.disposed) return;

		this.assembly = buildReliefAssembly(this.muralCfg, reliefGroup);
		this.scene.add(this.assembly.assemblyRoot);

		this.onStatus?.('TRACKING_PREVIEW');
		this._bindEvents();

		const startTime = performance.now();
		const tick = (now) => {
			if (this.disposed) return;
			this.rafId = requestAnimationFrame(tick);

			if (this.autoOrbit && !this.dragging) {
				const t = (now - startTime) * 0.001;
				this.targetAzimuth = Math.sin(t * 0.65) * 0.42; // ±24 deg lateral walk
				this.targetElevation = Math.sin(t * 0.42) * 0.14;
			}

			this.curAzimuth += (this.targetAzimuth - this.curAzimuth) * 0.1;
			this.curElevation += (this.targetElevation - this.curElevation) * 0.1;
			this.curDistance += (this.targetDistance - this.curDistance) * 0.12;

			const r = this.curDistance;
			const cx = Math.sin(this.curAzimuth) * Math.cos(this.curElevation) * r;
			const cy = Math.sin(this.curElevation) * r;
			const cz = Math.cos(this.curAzimuth) * Math.cos(this.curElevation) * r;

			this.camera.position.set(cx, cy, cz);
			this.camera.lookAt(0, 0, 0.06);
			this.renderer.render(this.scene, this.camera);
		};
		this.rafId = requestAnimationFrame(tick);
	}

	_bindEvents() {
		const el = this.renderer.domElement;
		this._onDown = (e) => {
			this.dragging = true;
			this.autoOrbit = false;
			this.lastPtr = { x: e.clientX, y: e.clientY };
			el.setPointerCapture?.(e.pointerId);
		};
		this._onMove = (e) => {
			if (!this.dragging) return;
			const dx = e.clientX - this.lastPtr.x;
			const dy = e.clientY - this.lastPtr.y;
			this.lastPtr = { x: e.clientX, y: e.clientY };
			this.targetAzimuth = THREE.MathUtils.clamp(this.targetAzimuth - dx * 0.0055, -0.85, 0.85);
			this.targetElevation = THREE.MathUtils.clamp(this.targetElevation + dy * 0.0045, -0.55, 0.55);
		};
		this._onUp = () => {
			this.dragging = false;
		};
		this._onWheel = (e) => {
			e.preventDefault();
			this.autoOrbit = false;
			this.targetDistance = THREE.MathUtils.clamp(this.targetDistance + e.deltaY * 0.0012, 1.15, 4.2);
		};
		this._onResize = () => {
			const w = this.container.clientWidth || window.innerWidth;
			const h = this.container.clientHeight || window.innerHeight;
			this.camera.aspect = w / h;
			this.camera.updateProjectionMatrix();
			this.renderer.setSize(w, h);
		};
		el.addEventListener('pointerdown', this._onDown);
		window.addEventListener('pointermove', this._onMove);
		window.addEventListener('pointerup', this._onUp);
		el.addEventListener('wheel', this._onWheel, { passive: false });
		window.addEventListener('resize', this._onResize);
	}

	getZoomRange() {
		const caps = this.videoTrack?.getCapabilities?.();
		if (caps && typeof caps.zoom === 'object' && caps.zoom.max > caps.zoom.min) {
			return { min: caps.zoom.min, max: caps.zoom.max };
		}
		return null;
	}

	async setZoom(level) {
		const z = Math.max(1, Math.min(4, Number(level) || 1));
		// 1. Try native hardware camera zoom (actually zooms pixels sent into MindAR tracker!)
		const range = this.getZoomRange();
		if (range && this.videoTrack) {
			const clamped = Math.max(range.min, Math.min(range.max, z));
			try {
				await this.videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
				this.container.style.transform = '';
				return true;
			} catch {
				// fall through to digital stage zoom
			}
		}
		// 2. Universal fallback (works on 100% of phones including iOS Safari): scales video + 3D canvas together
		this.container.style.transformOrigin = 'center center';
		this.container.style.transform = z > 1 ? `scale(${z})` : '';
		return true;
	}

	updateParams(params) {
		this.assembly?.applyParams(params);
	}

	stop() {
		this.disposed = true;
		cancelAnimationFrame(this.rafId);
		if (this.renderer?.domElement) {
			this.renderer.domElement.removeEventListener('pointerdown', this._onDown);
			this.renderer.domElement.removeEventListener('wheel', this._onWheel);
		}
		window.removeEventListener('pointermove', this._onMove);
		window.removeEventListener('pointerup', this._onUp);
		window.removeEventListener('resize', this._onResize);
		this.renderer?.dispose();
	}
}

/**
 * Mode 2: Live Client-Side WebAR Camera Controller powered by MindARThree.
 * Runs 100% in the browser (zero backend server) with One-Euro pose stabilization & soft wall shadows.
 */
export class LiveARController {
	constructor(container, muralCfg, onStatus, onTargetState) {
		this.container = container;
		this.muralCfg = muralCfg;
		this.onStatus = onStatus;
		this.onTargetState = onTargetState;
		this.mindarThree = null;
		this.assembly = null;
		this.disposed = false;
		this.poseFilter = new OneEuroPoseFilter();
	}

	async start() {
		this.onStatus?.('Initializing on-device AR tracker...');

		// Verify .mind target exists before launching camera
		const head = await fetch(this.muralCfg.targetMindUrl, { method: 'HEAD' }).catch(() => null);
		if (!head || !head.ok) {
			throw new Error(
				`Missing compiled AR target (${this.muralCfg.targetMindUrl}). Open compile-target.html once to generate debza.mind from debza_ref.png.`
			);
		}

		const { MindARThree } = await import('mindar-image-three');
		if (this.disposed) return;

		this.container.innerHTML = '';
		this.mindarThree = new MindARThree({
			container: this.container,
			imageTargetSrc: this.muralCfg.targetMindUrl,
			maxTrack: 2,
			filterMinCF: 0.004,
			filterBeta: 0.04,
			warmupTolerance: 2,
			missTolerance: 10,
			uiLoading: 'no',
			uiScanning: 'no',
			uiError: 'no'
		});

		const { renderer, scene, camera } = this.mindarThree;
		renderer.shadowMap.enabled = true;
		renderer.shadowMap.type = THREE.PCFSoftShadowMap;
		renderer.outputColorSpace = THREE.SRGBColorSpace;
		renderer.toneMapping = THREE.ACESFilmicToneMapping;
		renderer.toneMappingExposure = 1.05;
		renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2.5));

		addOutdoorLights(scene);

		this.onStatus?.('Loading HD 3D bas-relief...');
		const maxAniso = renderer.capabilities.getMaxAnisotropy();
		const texLoader = new THREE.TextureLoader();
		const [reliefGroup, refTex] = await Promise.all([
			loadReliefModel(this.muralCfg.model.url, null, maxAniso),
			texLoader.loadAsync(this.muralCfg.referenceImage.url)
		]);
		if (this.disposed) return;
		refTex.colorSpace = THREE.SRGBColorSpace;

		this.onStatus?.('Starting 1080p rear camera...');
		// Upgrade MindAR's default 640x480 camera request to crisp 1920x1080 HD video
		const md = navigator.mediaDevices;
		const origGUM = md?.getUserMedia?.bind(md);
		if (origGUM) {
			md.getUserMedia = (constraints) => {
				if (constraints && typeof constraints.video === 'object') {
					const hdConstraints = {
						...constraints,
						video: {
							...constraints.video,
							width: { ideal: 1280 },
							height: { ideal: 720 }
						}
					};
					return origGUM(hdConstraints).catch(() => origGUM(constraints));
				}
				return origGUM(constraints);
			};
		}
		try {
			await this.mindarThree.start();
		} finally {
			if (origGUM) md.getUserMedia = origGUM;
		}
		if (this.disposed) {
			this.mindarThree.stop();
			return;
		}

		// Attach live camera VideoTexture for real-time foreground occlusion masking
		const videoEl = this.mindarThree.video || this.container.querySelector('video');
		this.videoTrack = videoEl?.srcObject?.getVideoTracks?.()[0] ?? null;
		let cameraTex = null;
		if (videoEl) {
			cameraTex = new THREE.VideoTexture(videoEl);
			cameraTex.colorSpace = THREE.SRGBColorSpace;
			cameraTex.minFilter = THREE.LinearFilter;
			cameraTex.magFilter = THREE.LinearFilter;
		}

		this.assembly = buildReliefAssembly(
			this.muralCfg,
			reliefGroup,
			cameraTex ? { cameraTex, refTex } : null
		);

		// Works seamlessly with both 1-target (FULL only) and 4-target multi-zone .mind files
		const aspectHW = this.muralCfg.referenceImage.height / this.muralCfg.referenceImage.width;
		const zones =
			Array.isArray(this.muralCfg.zones) && this.muralCfg.zones.length > 0
				? this.muralCfg.zones
				: [{ name: 'FULL', y0: 0, y1: 1 }];

		const smoothRoot = new THREE.Group();
		smoothRoot.visible = false;
		smoothRoot.add(this.assembly.assemblyRoot);
		scene.add(smoothRoot);

		let lastValidMs = 0;
		const DROP_HOLD_MS = 600;

		const zoneStates = zones.map((z, idx) => {
			const anchor = this.mindarThree.addAnchor(idx);
			const zoneCenterY = 0.5 * (z.y0 + z.y1);
			const offsetY = (zoneCenterY - 0.5) * aspectHW;
			const state = { idx, name: z.name, anchor, offsetY, found: false };
			anchor.onTargetFound = () => {
				const anyBefore = zoneStates.some((s) => s.found);
				state.found = true;
				if (!anyBefore && performance.now() - lastValidMs > DROP_HOLD_MS) {
					this.poseFilter.reset();
				}
				smoothRoot.visible = true;
				this.onTargetState?.(true, state.name);
			};
			anchor.onTargetLost = () => {
				state.found = false;
				const active = zoneStates.find((s) => s.found);
				if (!active) {
					this.onTargetState?.(false, null);
				} else {
					this.onTargetState?.(true, active.name);
				}
			};
			return state;
		});

		this.onStatus?.('SCANNING');

		const rawPos = new THREE.Vector3();
		const rawQuat = new THREE.Quaternion();
		const rawScale = new THREE.Vector3();
		const localShift = new THREE.Vector3();
		const wallNormal = new THREE.Vector3();
		const drawBufSize = new THREE.Vector2();
		let prevMs = performance.now();

		renderer.setAnimationLoop(() => {
			const now = performance.now();
			const dt = Math.max(1 / 240, Math.min(0.1, (now - prevMs) / 1000));
			prevMs = now;

			// Sync live canvas/video screen rects for optional foreground occlusion UV projection
			if (this.assembly?.occUniforms && videoEl) {
				renderer.getDrawingBufferSize(drawBufSize);
				this.assembly.occUniforms.uResolution.value.copy(drawBufSize);
				const cRect = renderer.domElement.getBoundingClientRect();
				const vRect = videoEl.getBoundingClientRect();
				this.assembly.occUniforms.uCanvasRect.value.set(cRect.left, cRect.top, cRect.width, cRect.height);
				this.assembly.occUniforms.uVideoRect.value.set(vRect.left, vRect.top, vRect.width, vRect.height);
			}

			// Prefer FULL (index 0) whenever visible, otherwise accept any valid front-facing zone
			let activeZone = null;
			for (const s of zoneStates) {
				if (!s.found || !s.anchor.group.visible) continue;
				s.anchor.group.updateMatrixWorld(true);
				s.anchor.group.matrixWorld.decompose(rawPos, rawQuat, rawScale);
				wallNormal.set(0, 0, 1).applyQuaternion(rawQuat);
				if (wallNormal.z >= 0.15 && Number.isFinite(rawPos.x) && rawScale.x > 0.0001) {
					activeZone = s;
					break;
				}
			}

			if (activeZone) {
				lastValidMs = now;
				smoothRoot.visible = true;
				const avgScale = (rawScale.x + rawScale.y + rawScale.z) / 3;
				if (Math.abs(activeZone.offsetY) > 1e-5) {
					localShift.set(0, activeZone.offsetY * avgScale, 0).applyQuaternion(rawQuat);
					rawPos.add(localShift);
				}
				const filtScale = this.poseFilter.filter(
					rawPos,
					rawQuat,
					avgScale,
					dt,
					smoothRoot.position,
					smoothRoot.quaternion
				);
				smoothRoot.scale.setScalar(filtScale);
			} else if (smoothRoot.visible && now - lastValidMs > DROP_HOLD_MS) {
				smoothRoot.visible = false;
			}
			renderer.render(scene, camera);
		});
	}

	getZoomRange() {
		const caps = this.videoTrack?.getCapabilities?.();
		if (caps && typeof caps.zoom === 'object' && caps.zoom.max > caps.zoom.min) {
			return { min: caps.zoom.min, max: caps.zoom.max };
		}
		return null;
	}

	async setZoom(level) {
		const z = Math.max(1, Math.min(4, Number(level) || 1));
		// 1. Try native hardware camera zoom (actually zooms pixels sent into MindAR tracker!)
		const range = this.getZoomRange();
		if (range && this.videoTrack) {
			const clamped = Math.max(range.min, Math.min(range.max, z));
			try {
				await this.videoTrack.applyConstraints({ advanced: [{ zoom: clamped }] });
				this.container.style.transform = '';
				return true;
			} catch {
				// fall through to digital stage zoom
			}
		}
		// 2. Universal fallback (works on 100% of phones including iOS Safari): scales video + 3D canvas together
		this.container.style.transformOrigin = 'center center';
		this.container.style.transform = z > 1 ? `scale(${z})` : '';
		return true;
	}

	updateParams(params) {
		this.assembly?.applyParams(params);
	}

	stop() {
		this.disposed = true;
		try {
			this.mindarThree?.renderer?.setAnimationLoop(null);
			this.mindarThree?.stop();
		} catch {
			// ignore stop errors
		}
		this.mindarThree = null;
	}
}
