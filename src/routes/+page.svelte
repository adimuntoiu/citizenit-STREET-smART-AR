<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { page } from '$app/state';
	import type * as THREE from 'three';
	import CornerOverlay from '#lib/CornerOverlay.svelte';
	import ModelARCanvas, {
		type ARDiagnostics,
		type CalibrationGestureMode
	} from '#lib/3d/ModelARCanvas.svelte';
	import Model3DModal from '#lib/3d/Model3DModal.svelte';
	import { formatBytes, preloadPairModels } from '#lib/3d/modelLoader';
	import type { ModelAlignmentMode } from '#lib/3d/landmarkAlignment';
	import { composeCalibrationRotation } from '#lib/3d/modelNormalization';
	import {
		StaticManifestRepository,
		getCanvasAspectHW,
		getRotatedEdgeLabels,
		normalizeModelSpec,
		resolveCanvasConfig
	} from '#lib/manifest/repository';
	import type { ArtManifest, CanvasEdgeMap, NormalizedModelSpec } from '#lib/manifest/types';
	import { galleryService } from '#lib/gallery/galleryService';
	import { PaintingScanner, type TrackedPainting } from '#lib/recognition/scanner.svelte';
	import { evaluateAllPairSeams, type PaintingPoseFrame } from '#lib/seam/pairFrame';
	import { computeCanvasPoseFromCorners } from '#lib/seam/poseProjection';
	import { ARStateMachine, type ARStateSnapshot } from '#lib/state/arStateMachine';
	import { collectionStore } from '#lib/collection/collectionStore.svelte';
	import { StableTracker } from '#lib/collection/stableTracker';
	import { fade } from 'svelte/transition';
	import Logo from '#lib/components/Logo.svelte';
	import CircularButton from '#lib/components/CircularButton.svelte';

	const DEFAULT_EDGES: CanvasEdgeMap = { top: 'A', right: 'B', bottom: 'D', left: 'C' };

	const artistHref = $derived(page.data.user ? '/artist' : '/login');

	const scanner = new PaintingScanner();
	const stateMachine = new ARStateMachine();
	const stableTracker = new StableTracker({ stableDurationMs: 1500 });
	const preloadedIds = new Set<string>();

	let showSavedToast = $state(false);
	let savedToastTitle = $state('');
	let savedToastTimer: ReturnType<typeof setTimeout> | null = null;
	let showTutorial = $state(false);

	function dismissTutorial() {
		showTutorial = false;
		try {
			localStorage.setItem('citizenit_main_tutorial_seen_v1', '1');
		} catch {
			// ignore storage error
		}
	}

	let manifest = $state<ArtManifest | null>(null);
	let manifestError = $state<string | null>(null);
	let arSnapshot = $state<ARStateSnapshot>(stateMachine.getSnapshot(0));
	let renderFps = $state(0);

	let video = $state<HTMLVideoElement | null>(null);
	let boxWidth = $state(0);
	let boxHeight = $state(0);
	let videoWidth = $state(0);
	let videoHeight = $state(0);

	let show3DOverlay = $state(true);
	let showDebugHud = $state(false);
	let alignmentMode = $state<ModelAlignmentMode>('photo');
	let showLandmarkPins = $state(true);
	let arDiagnostics = $state<ARDiagnostics | null>(null);
	let selectedPainting = $state<TrackedPainting | null>(null);
	let uploadedModel = $state<THREE.Group | null>(null);
	let uploadedFilename = $state<string | null>(null);

	// Dev & calibration controls (always enabled for testing on live deployment)
	let isDev = $state(true);
	let calibrationMode = $state(false);
	let calibrationGestureMode = $state<CalibrationGestureMode>('rotate');
	let calibrationTargetId = $state('irlo1');
	let calibrationDrafts = $state<Record<string, NormalizedModelSpec>>({});
	let calibrationUndoStacks = $state<Record<string, NormalizedModelSpec[]>>({});
	let calibrationWireframe = $state(false);
	let calibrationOpacity = $state(0.85);
	let calibrationSaving = $state(false);
	let calibrationStatus = $state<string | null>(null);
	let lastGestureUndoAt = 0;

	const effectiveVideoWidth = $derived(videoWidth || 640);
	const effectiveVideoHeight = $derived(videoHeight || 480);

	const simBackdrop = $derived.by(() => {
		if (!scanner.isSimulating || scanner.paintings.length !== 1 || !boxWidth || !boxHeight) {
			return null;
		}
		const p = scanner.paintings[0];
		if (!p || p.corners.length !== 4) return null;
		const cfg = manifest ? resolveCanvasConfig(manifest, p.id) : null;
		const imageUrl = cfg?.imageTargetUrl;
		if (!imageUrl) return null;
		const scale = Math.max(boxWidth / effectiveVideoWidth, boxHeight / effectiveVideoHeight);
		const offsetX = (effectiveVideoWidth * scale - boxWidth) / 2;
		const offsetY = (effectiveVideoHeight * scale - boxHeight) / 2;
		const tlx = p.corners[0].x * effectiveVideoWidth * scale - offsetX;
		const tly = p.corners[0].y * effectiveVideoHeight * scale - offsetY;
		const brx = p.corners[2].x * effectiveVideoWidth * scale - offsetX;
		const bry = p.corners[2].y * effectiveVideoHeight * scale - offsetY;
		return {
			imageUrl,
			left: tlx,
			top: tly,
			width: Math.max(1, brx - tlx),
			height: Math.max(1, bry - tly)
		};
	});

	const running = $derived(
		scanner.status === 'scanning' ||
			scanner.status === 'detected' ||
			scanner.status === 'recognized' ||
			scanner.status === 'backend_unreachable' ||
			scanner.paintings.length > 0
	);

	const calibrationTargets = $derived.by(() => {
		if (!isDev || !manifest) return [];
		return [
			...manifest.canvases.map((c) => ({ id: c.id, label: c.id })),
			...manifest.seamRules.map((r) => ({
				id: r.id,
				label: r.id.startsWith('seam-') ? r.id : `seam-${r.id}`
			}))
		];
	});

	function getManifestSpec(m: ArtManifest | null, targetId: string): NormalizedModelSpec | null {
		if (!m) return null;
		const canvas = m.canvases.find((c) => c.id === targetId);
		if (canvas) return normalizeModelSpec(canvas.singleModel);
		const rule = m.seamRules.find((r) => r.id === targetId || `seam-${r.id}` === targetId);
		if (rule) return normalizeModelSpec(rule.combinedModel);
		return null;
	}

	function cloneSpec(spec: NormalizedModelSpec): NormalizedModelSpec {
		return {
			...spec,
			offset: [...spec.offset] as [number, number, number],
			rotation: [...spec.rotation] as [number, number, number],
			flip: [...spec.flip] as [boolean, boolean, boolean],
			anchors: spec.anchors ? { ...spec.anchors } : undefined
		};
	}

	const activeCalSpec = $derived.by<NormalizedModelSpec | null>(() => {
		if (!isDev) return null;
		return calibrationDrafts[calibrationTargetId] ?? getManifestSpec(manifest, calibrationTargetId);
	});

	function setCalibrationStatus(msg: string) {
		calibrationStatus = msg;
		setTimeout(() => {
			if (calibrationStatus === msg) calibrationStatus = null;
		}, 2400);
	}

	function ensureCalibrationDraft(targetId: string) {
		if (!isDev || calibrationDrafts[targetId]) return;
		const base = getManifestSpec(manifest, targetId);
		if (base) {
			calibrationDrafts = { ...calibrationDrafts, [targetId]: cloneSpec(base) };
		}
	}

	function toggleCalibrationMode() {
		if (!isDev) return;
		calibrationMode = !calibrationMode;
		if (calibrationMode) {
			if (scanner.paintings.length >= 2 && arDiagnostics?.activeSeam?.ruleId) {
				calibrationTargetId = arDiagnostics.activeSeam.ruleId;
			} else if (scanner.paintings.length > 0 && manifest) {
				calibrationTargetId = canonicalizeId(scanner.paintings[0].id);
			} else if (manifest?.canvases[0]) {
				calibrationTargetId = manifest.canvases[0].id;
			}
			ensureCalibrationDraft(calibrationTargetId);
			show3DOverlay = true;
		}
	}

	function pushUndoSnapshot(targetId: string) {
		const current = calibrationDrafts[targetId] ?? getManifestSpec(manifest, targetId);
		if (!current) return;
		const existing = calibrationUndoStacks[targetId] ?? [];
		calibrationUndoStacks = {
			...calibrationUndoStacks,
			[targetId]: [...existing.slice(-29), cloneSpec(current)]
		};
	}

	function handleCalibrationSpecChange(next: NormalizedModelSpec, pushUndo = false) {
		if (!isDev) return;
		if (pushUndo) {
			pushUndoSnapshot(calibrationTargetId);
		}
		calibrationDrafts = {
			...calibrationDrafts,
			[calibrationTargetId]: cloneSpec(next)
		};
	}

	function handleCalibrationDrag(dxLocal: number, dyLocal: number) {
		if (!isDev || !calibrationMode || !activeCalSpec) return;
		const now = performance.now();
		if (now - lastGestureUndoAt > 600) {
			pushUndoSnapshot(calibrationTargetId);
		}
		lastGestureUndoAt = now;
		const clampOffset = (v: number) => Math.round(Math.max(-2.5, Math.min(2.5, v)) * 1000) / 1000;
		const next = cloneSpec(activeCalSpec);
		next.offset = [
			clampOffset(next.offset[0] + dxLocal),
			clampOffset(next.offset[1] + dyLocal),
			next.offset[2]
		];
		calibrationDrafts = { ...calibrationDrafts, [calibrationTargetId]: next };
	}

	function handleCalibrationScale(scaleFactor: number) {
		if (!isDev || !calibrationMode || !activeCalSpec) return;
		const now = performance.now();
		if (now - lastGestureUndoAt > 600) {
			pushUndoSnapshot(calibrationTargetId);
		}
		lastGestureUndoAt = now;
		const next = cloneSpec(activeCalSpec);
		next.scale = Math.round(Math.max(0.05, Math.min(5, next.scale * scaleFactor)) * 1000) / 1000;
		calibrationDrafts = { ...calibrationDrafts, [calibrationTargetId]: next };
	}

	function handleCalibrationRotate(dPitchDeg: number, dYawDeg: number, dRollDeg: number) {
		if (!isDev || !calibrationMode || !activeCalSpec) return;
		const now = performance.now();
		if (now - lastGestureUndoAt > 600) {
			pushUndoSnapshot(calibrationTargetId);
		}
		lastGestureUndoAt = now;
		const next = cloneSpec(activeCalSpec);
		next.rotation = composeCalibrationRotation(next.rotation, dPitchDeg, dYawDeg, dRollDeg);
		calibrationDrafts = { ...calibrationDrafts, [calibrationTargetId]: next };
	}

	function handleCalibrationUndo() {
		if (!isDev) return;
		const stack = calibrationUndoStacks[calibrationTargetId] ?? [];
		if (stack.length === 0) return;
		const prev = stack[stack.length - 1];
		calibrationUndoStacks = {
			...calibrationUndoStacks,
			[calibrationTargetId]: stack.slice(0, -1)
		};
		calibrationDrafts = {
			...calibrationDrafts,
			[calibrationTargetId]: cloneSpec(prev)
		};
	}

	function handleCalibrationReset() {
		if (!isDev) return;
		const base = getManifestSpec(manifest, calibrationTargetId);
		if (!base) return;
		pushUndoSnapshot(calibrationTargetId);
		calibrationDrafts = {
			...calibrationDrafts,
			[calibrationTargetId]: cloneSpec(base)
		};
		setCalibrationStatus('Reset to manifest');
	}

	async function handleCalibrationCopyJson() {
		if (!isDev || !activeCalSpec) return;
		try {
			await navigator.clipboard.writeText(JSON.stringify(activeCalSpec, null, 2));
			setCalibrationStatus('Copied JSON');
		} catch {
			setCalibrationStatus('Copy failed');
		}
	}

	async function handleCalibrationSave() {
		if (!isDev || !activeCalSpec) return;
		calibrationSaving = true;
		try {
			const { saveCalibrationSpec } = await import('#lib/calibration/saveCalibration');
			const result = await saveCalibrationSpec(calibrationTargetId, activeCalSpec);
			if (!result.ok || !result.manifest) {
				setCalibrationStatus(result.error ?? 'Save error');
				return;
			}
			manifest = result.manifest;
			const updatedSpec = getManifestSpec(result.manifest, calibrationTargetId);
			if (updatedSpec) {
				calibrationDrafts = {
					...calibrationDrafts,
					[calibrationTargetId]: cloneSpec(updatedSpec)
				};
			}
			setCalibrationStatus('Saved manifest.json');
		} catch (err) {
			setCalibrationStatus(err instanceof Error ? err.message : 'Save failed');
		} finally {
			calibrationSaving = false;
		}
	}

	function canonicalizeId(rawId: string): string {
		return manifest ? (resolveCanvasConfig(manifest, rawId)?.id ?? rawId) : rawId;
	}

	scanner.onDetectionSample = (activeList, nowMs) => {
		const paintingsToEval = scanner.paintings.length >= 2 ? scanner.paintings : activeList;
		const targets = paintingsToEval.map((p) => {
			const canonicalId = canonicalizeId(p.id);
			if (manifest && !preloadedIds.has(canonicalId)) {
				preloadedIds.add(canonicalId);
				void preloadPairModels(manifest, canonicalId);
			}
			return {
				id: canonicalId,
				rotationDeg: p.rotationDeg,
				snappedRotationDeg: p.snappedRotationDeg
			};
		});

		let stateKey: string | undefined;
		let isCombined = false;

		const effectiveVW = videoWidth || video?.videoWidth || 640;
		const effectiveVH = videoHeight || video?.videoHeight || 480;
		const effectiveBW = boxWidth || effectiveVW;
		const effectiveBH = boxHeight || effectiveVH;

		if (manifest && paintingsToEval.length >= 2) {
			const poseFrames: PaintingPoseFrame[] = [];
			for (const p of paintingsToEval) {
				const cfg = manifest ? resolveCanvasConfig(manifest, p.id) : null;
				const proj = computeCanvasPoseFromCorners(
					canonicalizeId(p.id),
					p.corners,
					effectiveVW,
					effectiveVH,
					effectiveBW,
					effectiveBH,
					p.pose,
					50,
					getCanvasAspectHW(cfg)
				);
				if (proj) {
					poseFrames.push({
						id: proj.id,
						position: proj.screenPosition,
						quaternion: proj.quaternion,
						scale: proj.scale,
						corners: p.corners
					});
				}
			}

			const allSeams = evaluateAllPairSeams(poseFrames, manifest);
			const primarySeam = allSeams[0];
			if (primarySeam?.isCompatible && primarySeam.arrangementKey) {
				stateKey = `seam:${primarySeam.arrangementKey}`;
				isCombined = true;
			}
		}

		arSnapshot = stateMachine.observe({ targets, stateKey, isCombined }, nowMs);
	};

	async function handleAutoSave(artworkId: string, primary?: TrackedPainting) {
		const cfg = manifest ? resolveCanvasConfig(manifest, artworkId) : null;
		const title = cfg?.name ?? primary?.title ?? artworkId;
		const artistName = primary?.artist || manifest?.artist || 'IRLO';
		const modelUrl = cfg?.singleModel.url ?? primary?.modelUrl ?? null;
		const thumbUrl = primary?.modelUrl ? `/demo/${artworkId}.jpg` : `/demo/${artworkId}.jpg`;

		await collectionStore.save({
			artworkId,
			title,
			artistName,
			thumbUrl,
			modelUrl,
			scannedAt: Date.now()
		});

		savedToastTitle = title;
		showSavedToast = true;
		if (savedToastTimer) clearTimeout(savedToastTimer);
		savedToastTimer = setTimeout(() => {
			showSavedToast = false;
		}, 2400);
	}

	function handleFrameTick(nowMs: number) {
		const next = stateMachine.advanceTime(nowMs);
		if (
			next.state !== arSnapshot.state ||
			next.isHolding !== arSnapshot.isHolding ||
			Math.abs(next.generatingProgress - arSnapshot.generatingProgress) > 0.005 ||
			Math.abs(next.crossFadeAlpha - arSnapshot.crossFadeAlpha) > 0.005 ||
			(next.isHolding && Math.abs(next.holdElapsedMs - arSnapshot.holdElapsedMs) > 40)
		) {
			arSnapshot = next;
		}

		// Auto-save to collection on stable tracking (~1.5s) across ALL tracked paintings
		for (const p of scanner.paintings) {
			const trackingTargetId = canonicalizeId(p.id);
			const result = stableTracker.update(trackingTargetId, nowMs);
			if (result.saved && result.artworkId) {
				void handleAutoSave(result.artworkId, p);
				break;
			}
		}
	}

	function stopScanner() {
		scanner.stop();
		stateMachine.reset();
		preloadedIds.clear();
		arSnapshot = stateMachine.getSnapshot(0);
		arDiagnostics = null;
		renderFps = 0;
		calibrationMode = false;
		if (savedToastTimer) {
			clearTimeout(savedToastTimer);
			savedToastTimer = null;
		}
		showSavedToast = false;
	}

	function syncVideoSize() {
		if (!video) return;
		videoWidth = video.videoWidth;
		videoHeight = video.videoHeight;
	}

	async function startScanner() {
		if (!video) return;
		await scanner.start(video);
	}

	function onVisibilityChange() {
		if (document.hidden) {
			scanner.pause();
		} else {
			void scanner.resume();
		}
	}

	function onModelUploaded(group: THREE.Group, filename: string) {
		uploadedModel = group;
		uploadedFilename = filename;
	}

	onMount(async () => {
		try {
			if (!localStorage.getItem('citizenit_main_tutorial_seen_v1')) {
				showTutorial = true;
			}
		} catch {
			showTutorial = true;
		}
		void collectionStore.init();
		try {
			const repo = new StaticManifestRepository('/demo/manifest.json');
			const loaded = await repo.loadManifest();

			// Merge published artworks from galleryService so custom artist paintings have canvas configs
			try {
				const published = await galleryService.getPublishedArtworks();
				for (const art of published) {
					const artId = art.id || art.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
					if (!loaded.canvases.some((c) => c.id === artId)) {
						loaded.canvases.push({
							id: artId,
							name: art.title,
							imageTargetUrl: art.image_path,
							edges: { ...DEFAULT_EDGES },
							singleModel: {
								url: art.model_path || '/demo/models/default.glb',
								mode: 'overlay',
								scale: 1.0,
								pivot: 'base',
								offset: [0, 0, 0.02],
								rotation: [0, 0, 0]
							}
						});
					}
				}
			} catch (e) {
				console.warn('Could not fetch published artist artworks for manifest:', e);
			}

			manifest = loaded;
			scanner.holdMs = loaded.animation.dropHoldMs;
			stateMachine.updateConfig(loaded.animation);
		} catch (err) {
			manifestError = err instanceof Error ? err.message : 'Failed to load demo manifest';
		}

		if (video) {
			void startScanner();
		}
	});

	onDestroy(() => stopScanner());
</script>

<svelte:document onvisibilitychange={onVisibilityChange} />

<main
	class="relative h-dvh w-screen overflow-hidden bg-black select-none"
	bind:clientWidth={boxWidth}
	bind:clientHeight={boxHeight}
>
	<video
		bind:this={video}
		playsinline
		muted
		autoplay
		onloadedmetadata={syncVideoSize}
		onresize={syncVideoSize}
		class="h-full w-full object-cover {running ? 'opacity-100' : 'opacity-0'}"
	>
		<track kind="captions" />
	</video>

	<!-- Simulated Target Photo Backdrop (only visible during dev simulation) -->
	{#if simBackdrop}
		<img
			src={simBackdrop.imageUrl}
			alt="Simulated target"
			class="pointer-events-none absolute z-0 object-fill"
			style="left: {simBackdrop.left}px; top: {simBackdrop.top}px; width: {simBackdrop.width}px; height: {simBackdrop.height}px;"
		/>
	{/if}

	<!-- 2D Corner + Oriented Edge Tracking Overlay (A/B/C/D rotates physically with artwork) -->
	<CornerOverlay
		paintings={scanner.paintings}
		corners={scanner.corners}
		{manifest}
		activeSeam={arDiagnostics?.activeSeam ?? null}
		landmarks={arDiagnostics?.landmarks}
		{showLandmarkPins}
		videoWidth={effectiveVideoWidth}
		videoHeight={effectiveVideoHeight}
		width={boxWidth}
		height={boxHeight}
	/>

	<!-- 3D AR Model Overlay (manifest GLBs + generating hologram + smooth cross-fade) -->
	{#if running}
		<ModelARCanvas
			paintings={scanner.paintings}
			corners={scanner.corners}
			paintingId={scanner.paintingId}
			customModelUrl={scanner.modelUrl}
			{manifest}
			arState={isDev && calibrationMode
				? calibrationTargetId.startsWith('seam-')
					? 'tracking_combined'
					: 'tracking_single'
				: arSnapshot.state}
			generatingProgress={arSnapshot.generatingProgress}
			crossFadeAlpha={isDev && calibrationMode ? 1 : arSnapshot.crossFadeAlpha}
			videoWidth={effectiveVideoWidth}
			videoHeight={effectiveVideoHeight}
			width={boxWidth}
			height={boxHeight}
			userModel={uploadedModel}
			visible={show3DOverlay}
			calibrationMode={isDev ? calibrationMode : false}
			calibrationTargetId={isDev ? calibrationTargetId : null}
			calibrationSpec={isDev ? activeCalSpec : null}
			calibrationWireframe={isDev ? calibrationWireframe : false}
			calibrationOpacity={isDev ? calibrationOpacity : 1}
			calibrationGestureMode={isDev ? calibrationGestureMode : 'rotate'}
			{alignmentMode}
			onFpsUpdate={(fps) => (renderFps = fps)}
			onFrameTick={handleFrameTick}
			onDiagnosticsUpdate={(diag) => (arDiagnostics = diag)}
			onCalibrationDrag={isDev ? handleCalibrationDrag : undefined}
			onCalibrationScale={isDev ? handleCalibrationScale : undefined}
			onCalibrationRotate={isDev ? handleCalibrationRotate : undefined}
		/>
	{/if}

	<!-- Main Navigation Bar (Mockup 2) -->
	<header
		class="fixed top-0 right-0 left-0 z-30 flex items-center justify-between gap-2 px-4 pt-[max(1rem,env(safe-area-inset-top))]"
	>
		<!-- Top-Left: Saved Collection Icon Button (Mockup 2) -->
		<CircularButton href="/saved" ariaLabel="View Saved Collection" size="md">
			<svg class="h-6 w-6 text-zinc-800" fill="none" stroke="currentColor" viewBox="0 0 24 24">
				<rect x="3" y="3" width="18" height="18" rx="3" stroke-width="1.8" />
				<path d="M3 16l5-5 4 4 5-6 4 5" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
				<circle cx="8" cy="8" r="1.5" fill="currentColor" stroke="none" />
			</svg>
		</CircularButton>

		<!-- Center Status Pill -->
		{#if running}
			<div
				class="hidden sm:flex items-center gap-2.5 rounded-full border border-white/15 bg-zinc-950/85 px-3.5 py-2 text-xs font-medium text-white backdrop-blur-xl"
			>
				{#if arSnapshot.state === 'generating'}
					<span class="h-2.5 w-2.5 animate-ping rounded-full bg-amber-400"></span>
					<span>Generating 3D model…</span>
				{:else if scanner.status === 'detected' || scanner.status === 'recognized' || arSnapshot.isHolding}
					<span class="h-2.5 w-2.5 rounded-full {arSnapshot.isHolding ? 'bg-amber-400' : 'bg-emerald-400'}"></span>
					<span>
						{scanner.paintings.length > 1
							? `${scanner.paintings.length} paintings locked`
							: 'Painting locked'}
					</span>
				{:else if scanner.status === 'backend_unreachable'}
					<button
						type="button"
						onclick={() => (showDebugHud = true)}
						class="flex items-center gap-1.5 text-amber-300 hover:text-white cursor-pointer"
						title="Tap to open Dev HUD / Simulation controls"
					>
						<span class="h-2.5 w-2.5 rounded-full bg-amber-400 animate-pulse"></span>
						<span>Dev Mode · Tap to Test AR</span>
					</button>
				{:else}
					<span class="h-2.5 w-2.5 animate-pulse rounded-full bg-sky-400"></span>
					<span>Scan painting</span>
				{/if}
			</div>
		{/if}

		<!-- Top-Right: Dev Controls + Artist Profile Icon Button (Mockup 2) -->
		<div class="flex items-center gap-2">
			{#if isDev}
				<button
					type="button"
					onclick={toggleCalibrationMode}
					class="rounded-full border px-2.5 py-1.5 text-[10px] font-semibold backdrop-blur-xl transition-colors {calibrationMode
						? 'border-amber-400 bg-amber-500/25 text-amber-200'
						: 'border-white/15 bg-zinc-950/80 text-zinc-300 hover:text-white'}"
				>
					{calibrationMode ? 'Cal: ON' : 'Cal'}
				</button>
				<button
					type="button"
					onclick={() => (showDebugHud = !showDebugHud)}
					class="rounded-full border px-2.5 py-1.5 text-[10px] font-semibold backdrop-blur-xl transition-colors {showDebugHud
						? 'border-emerald-400 bg-emerald-500/25 text-emerald-200'
						: 'border-white/15 bg-zinc-950/80 text-zinc-300 hover:text-white'}"
				>
					{showDebugHud ? 'HUD: ON' : 'HUD: OFF'}
				</button>
			{/if}

			<button
				type="button"
				onclick={() => (isDev = !isDev)}
				class="rounded-full border border-white/10 bg-zinc-950/80 px-2 py-1 text-[9px] font-mono text-zinc-400 backdrop-blur-xl hover:text-white"
				title="Toggle Dev Mode"
			>
				{isDev ? 'DEV' : 'PROD'}
			</button>

			<CircularButton href={artistHref} ariaLabel={page.data.user ? 'Artist Dashboard' : 'Artist Login'} size="md">
				<svg class="h-6 w-6 text-zinc-800" fill="none" stroke="currentColor" viewBox="0 0 24 24">
					<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
				</svg>
			</CircularButton>
		</div>
	</header>

	<!-- Fading "Saved" Toast Notification -->
	{#if showSavedToast}
		<div
			class="pointer-events-none fixed top-20 left-1/2 z-50 -translate-x-1/2"
			transition:fade={{ duration: 180 }}
		>
			<div
				class="flex items-center gap-2.5 rounded-full border border-emerald-400/35 bg-zinc-950/90 px-4 py-2 text-xs font-semibold text-emerald-300 shadow-2xl backdrop-blur-xl"
			>
				<span class="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
					<svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7" />
					</svg>
				</span>
				<span>Saved "{savedToastTitle}"</span>
			</div>
		</div>
	{/if}

	<!-- Bottom Center: artizART Logo over Camera Feed (Mockup 2) -->
	{#if !scanner.paintings.length}
		<div
			class="pointer-events-none fixed bottom-[max(1.5rem,env(safe-area-inset-bottom))] left-1/2 z-30 -translate-x-1/2"
		>
			<div class="rounded-full border border-white/40 bg-white/85 px-6 py-2.5 shadow-[0_4px_20px_rgba(0,0,0,0.18)] backdrop-blur-md">
				<Logo accent="purple" size="md" />
			</div>
		</div>
	{/if}

		<!-- "Generating 3D model…" Hologram Progress Banner -->
		{#if arSnapshot.state === 'generating'}
			<div class="pointer-events-none fixed inset-x-0 top-20 z-30 flex justify-center px-4">
				<div class="w-full max-w-xs rounded-2xl border border-emerald-400/35 bg-zinc-950/90 px-4 py-3 text-center shadow-2xl backdrop-blur-xl">
					<div class="flex items-center justify-center gap-2 text-xs font-semibold tracking-wide text-emerald-300">
						<span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-emerald-400 border-t-transparent"></span>
						<span>Generating 3D model…</span>
						<span class="font-mono text-zinc-300">
							{Math.round(arSnapshot.generatingProgress * 100)}%
						</span>
					</div>
					<div class="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
						<div
							class="h-full rounded-full bg-gradient-to-r from-emerald-400 to-sky-400 transition-[width] duration-75"
							style="width: {Math.round(arSnapshot.generatingProgress * 100)}%"
						></div>
					</div>
				</div>
			</div>
		{/if}

		<!-- Debug HUD (Dark Translucent Telemetry Panel) -->
		{#if showDebugHud}
			<aside
				class="fixed top-16 left-3 z-30 w-[min(21rem,calc(100vw-1.5rem))] overflow-y-auto rounded-2xl border border-white/15 bg-zinc-950/85 p-3 font-mono text-[11px] leading-snug text-zinc-200 backdrop-blur-xl {isDev && calibrationMode
					? 'max-h-[34dvh]'
					: 'max-h-[56dvh]'}"
			>
				<div class="mb-2 flex items-center justify-between gap-2 border-b border-white/10 pb-1.5">
					<span class="font-sans text-[11px] font-bold tracking-wider text-emerald-400 uppercase">
						AR Debug HUD
					</span>
					<div class="flex items-center gap-1.5">
						<span class="text-[10px] text-zinc-400">
							{renderFps} FPS · {scanner.opticalFlowActive ? `Track ${scanner.trackFps} Hz · ` : ''}Detect {scanner.detectFps} Hz ({scanner.detectLatencyMs} ms)
						</span>
						{#if isDev}
							<button
								type="button"
								onclick={toggleCalibrationMode}
								class="rounded-lg border px-2 py-0.5 font-sans text-[10px] font-bold transition-colors {calibrationMode
									? 'border-amber-400/60 bg-amber-500/25 text-amber-200'
									: 'border-white/15 bg-zinc-900 text-zinc-300 hover:text-white'}"
							>
								{calibrationMode ? 'Cal: ON' : 'Calibrate'}
							</button>
						{/if}
					</div>
				</div>

				<div class="grid grid-cols-2 gap-x-2 gap-y-1 text-[10px]">
					<div class="text-zinc-400">State:</div>
					<div class="font-semibold text-white">{arSnapshot.state}</div>

					<div class="text-zinc-400">Active Key:</div>
					<div class="truncate text-sky-300">{arSnapshot.activeKey ?? 'none'}</div>

					<div class="text-zinc-400">Debounce:</div>
					<div>
						{arSnapshot.pendingFrames}/{arSnapshot.requiredDebounceFrames}
						{arSnapshot.pendingKey ? `(${arSnapshot.pendingKey})` : ''}
					</div>

					<div class="text-zinc-400">Drop Hold:</div>
					<div class={arSnapshot.isHolding ? 'text-amber-300' : 'text-zinc-300'}>
						{arSnapshot.isHolding
							? `${Math.round(arSnapshot.holdElapsedMs)} / ${arSnapshot.dropHoldMs} ms`
							: `ready (${arSnapshot.dropHoldMs} ms)`}
					</div>

					<div class="text-zinc-400">Fade Alpha:</div>
					<div>{arSnapshot.crossFadeAlpha.toFixed(2)}</div>
				</div>

				{#if scanner.paintings.length > 0}
					<div class="mt-2 space-y-1.5 border-t border-white/10 pt-2">
						{#each scanner.paintings as p (p.id)}
							{@const cfg = manifest ? resolveCanvasConfig(manifest, p.id) : null}
							{@const canonId = cfg?.id ?? p.id}
							{@const rotatedEdges = getRotatedEdgeLabels(cfg?.edges ?? DEFAULT_EDGES, p.snappedRotationDeg)}
							{@const plane = arDiagnostics?.planes[canonId]}
							<div class="rounded-xl border border-white/10 bg-zinc-900/80 p-2">
								<div class="flex items-center justify-between">
									<span class="font-bold text-emerald-300">{canonId}</span>
									<span class="text-zinc-400">{p.inliers} inliers</span>
								</div>
								<div class="mt-0.5 text-[10px] text-zinc-300">
									Rot: {p.rotationDeg.toFixed(1)}° (snap {p.snappedRotationDeg}°)
								</div>
								<div class="mt-0.5 text-[10px] text-amber-300">
									Edges T:{rotatedEdges.top} R:{rotatedEdges.right} B:{rotatedEdges.bottom} L:{rotatedEdges.left}
								</div>
								{#if p.pose}
									<div class="mt-0.5 text-[10px] text-sky-300">
										Pos: [{p.pose.position.map((v: number) => v.toFixed(2)).join(', ')}]
									</div>
									<div class="text-[10px] text-zinc-400">
										Norm: [{p.pose.normal.map((v: number) => v.toFixed(2)).join(', ')}]
									</div>
								{/if}
								{#if plane}
									<div class="mt-0.5 text-[10px] text-violet-300">
										Plane: {Math.round(plane.avgWidthPx)}×{Math.round(plane.avgHeightPx)}px · span {Math.round(plane.spanPx)}px · Z={plane.depthCanvasUnits.toFixed(2)} · scale={plane.scale.toFixed(2)} (vFOV {plane.vFovDeg}°)
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{:else}
					<p class="mt-2 border-t border-white/10 pt-2 text-[10px] text-zinc-500">
						No painting locked in frame.
					</p>
				{/if}

				{#if arDiagnostics?.allSeams && arDiagnostics.allSeams.length > 0}
					<div class="mt-2 space-y-1.5 border-t border-white/10 pt-2">
						<div class="text-[10px] font-bold text-amber-300 uppercase">
							Seam Telemetry ({arDiagnostics.allSeams.length})
						</div>
						{#each arDiagnostics.allSeams as seam, sIdx (`${seam.canvasAId}-${seam.canvasBId}-${sIdx}`)}
							<div class="rounded-xl border border-white/10 bg-zinc-900/80 p-2 text-[10px]">
								<div class="flex items-center justify-between gap-1">
									<span class="font-bold text-sky-300">
										{seam.canvasAId} ({seam.sideA}:{seam.edgeA}) ↔ {seam.canvasBId} ({seam.sideB}:{seam.edgeB})
									</span>
									<span
										class="rounded px-1.5 py-0.5 font-bold {seam.isCompatible
											? 'bg-emerald-500/20 text-emerald-300'
											: 'bg-rose-500/20 text-rose-300'}"
									>
										{seam.isCompatible ? 'YES' : 'NO'}
									</span>
								</div>
								<div class="mt-0.5 text-white">
									Key: <span class="text-emerald-300">{seam.arrangementKey ?? 'none (individual)'}</span> · Sides: {seam.edgeA} ↔ {seam.edgeB}
								</div>
								<div class="mt-0.5 text-zinc-300">
									gap={(seam.gapRatio * 100).toFixed(1)}% · lat={(seam.lateralOffsetRatio * 100).toFixed(1)}% · angle={seam.normalAngleDeg.toFixed(1)}°
								</div>
								{#if !seam.isCompatible && seam.failureReasons.length > 0}
									<div class="mt-0.5 text-rose-300">
										{seam.failureReasons.join(' · ')}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				{#if arDiagnostics?.modelLoads && arDiagnostics.modelLoads.length > 0}
					<div class="mt-2 space-y-1 border-t border-white/10 pt-2">
						<div class="text-[10px] font-bold text-cyan-300 uppercase">Model Size</div>
						{#each arDiagnostics.modelLoads as load (load.url)}
							{@const fileName = load.url.split('/').pop() ?? load.url}
							<div class="flex items-center justify-between gap-2 text-[10px]">
								<span class="truncate text-zinc-300" title={load.url}>{fileName}</span>
								{#if load.status === 'loading'}
									<span class="shrink-0 font-semibold text-amber-300">
										{formatBytes(load.loadedBytes)}{load.totalBytes
											? ` / ${formatBytes(load.totalBytes)} (${Math.round((load.loadedBytes / load.totalBytes) * 100)}%)`
											: ' ...'}
									</span>
								{:else if load.status === 'error'}
									<span class="shrink-0 font-semibold text-rose-400">error</span>
								{:else}
									<span class="shrink-0 font-semibold text-emerald-300">
										{load.totalBytes
											? formatBytes(load.totalBytes)
											: load.loadedBytes > 0
												? formatBytes(load.loadedBytes)
												: 'cached'}
									</span>
								{/if}
							</div>
						{/each}
					</div>
				{/if}

				{#if arDiagnostics && Object.keys(arDiagnostics.landmarks ?? {}).length > 0}
					<div class="mt-2 space-y-1.5 border-t border-white/10 pt-2">
						<div class="flex items-center justify-between">
							<span class="text-[10px] font-bold text-amber-300 uppercase">Alignment Mode</span>
							<span class="text-[10px] text-zinc-400">
								{alignmentMode === 'landmarks' ? 'Coord + Pixel' : 'Photo Fit'}
							</span>
						</div>
						{#each Object.entries(arDiagnostics.landmarks) as [lmId, lm] (lmId)}
							<div class="rounded-xl border border-white/10 bg-zinc-900/80 p-2 text-[10px]">
								<div class="flex items-center justify-between">
									<span class="font-bold text-white">{lmId}</span>
									<span class="text-zinc-400">{lm.landmarkCount} pts</span>
								</div>
								<div class="mt-0.5 flex items-center justify-between text-zinc-300">
									<span>Photo Fit RMSE:</span>
									<span class={lm.mode === 'photo' ? 'font-bold text-emerald-300' : ''}>
										{lm.photoRmsePx.toFixed(1)} px
									</span>
								</div>
								<div class="flex items-center justify-between text-zinc-300">
									<span>Coord+Pixel RMSE:</span>
									<span class={lm.mode === 'landmarks' ? 'font-bold text-cyan-300' : ''}>
										{lm.landmarkRmsePx.toFixed(1)} px
									</span>
								</div>
							</div>
						{/each}
					</div>
				{/if}

				{#if arDiagnostics && Object.keys(arDiagnostics.models).length > 0}
					<div class="mt-2 space-y-1.5 border-t border-white/10 pt-2">
						<div class="text-[10px] font-bold text-sky-300 uppercase">Model Bounds (after load)</div>
						{#each Object.entries(arDiagnostics.models) as [modelId, rep] (modelId)}
							<div class="rounded-xl border border-white/10 bg-zinc-900/80 p-2 text-[10px]">
								<div class="flex items-center justify-between">
									<span class="font-bold text-white">{modelId}</span>
									<span class="text-zinc-400">{rep.units}</span>
								</div>
								<div class="text-zinc-300">
									rawSize: [{rep.rawSize.map((v: number) => v.toFixed(3)).join(', ')}]
								</div>
								<div class="text-zinc-400">
									rawCenter: [{rep.rawCenter.map((v: number) => v.toFixed(3)).join(', ')}]
								</div>
								<div class="text-amber-300">
									originRelBox: [{rep.originRelativeToBox.map((v: number) => v.toFixed(2)).join(', ')}]
								</div>
								<div class="text-emerald-300">
									normSize: [{rep.normalizedSize.map((v: number) => v.toFixed(3)).join(', ')}] ({rep.mode}/{rep.pivot}/{rep.axisConvention})
								</div>
							</div>
						{/each}
					</div>
				{/if}

				{#if manifestError}
					<p class="mt-2 text-[10px] text-red-400">Manifest: {manifestError}</p>
				{/if}

				{#if isDev}
					<!-- Simulation & Dev Triggers (for testing on Live Deployment) -->
					<div class="mt-2.5 border-t border-white/10 pt-2 text-[10px]">
						<div class="mb-1.5 flex items-center justify-between font-bold text-zinc-400 uppercase tracking-wider">
							<span>Simulate AR Target</span>
							{#if scanner.paintings.length > 0}
								<button
									type="button"
									onclick={() => scanner.clearSimulation()}
									class="text-[9px] text-red-400 hover:underline"
								>
									Clear Target
								</button>
							{/if}
						</div>
						<div class="grid grid-cols-2 gap-1.5 font-sans">
							<button
								type="button"
								onclick={() => scanner.simulate('irlo1', 'Irlo I — Stone Guardian', 'IRLO', '/demo/models/irlo1_single.glb')}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								IRLO 1
							</button>
							<button
								type="button"
								onclick={() => scanner.simulate('irlo2', 'Irlo II — Inverted Horizon', 'IRLO', '/demo/models/irlo2_single.glb')}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								IRLO 2
							</button>
							<button
								type="button"
								onclick={() => scanner.simulate('irloAbstract1', 'IRLO Abstract I', 'IRLO', '/demo/models/irloAbstract1.glb')}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Abstract 1
							</button>
							<button
								type="button"
								onclick={() => scanner.simulate('irloAbstract2', 'IRLO Abstract II', 'IRLO', '/demo/models/irloAbstract2.glb')}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Abstract 2
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'cactus',
										'Brothers of Light — Cactus Hamsa',
										'Brothers of Light',
										'/demo/models/cactus.glb',
										2356 / 1930
									)}
								class="col-span-2 rounded border border-amber-500/40 bg-amber-950/40 px-2 py-1.5 text-center font-bold text-amber-200 hover:bg-amber-900/50"
							>
								Cactus (Hamsa)
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'apolo',
										'Apolo',
										'artizART',
										'/demo/models/apolo.glb',
										777 / 3268
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Apolo
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'fata',
										'Fata',
										'artizART',
										'/demo/models/fata.glb',
										3795 / 1624
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Fata
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'neam-furat-caciula-1',
										'Neam Furat Caciula 1',
										'artizART',
										'/demo/models/neam%20furat%20caciula%201.glb',
										1670 / 983
									)}
								class="col-span-2 rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Neam Furat Caciula 1
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'ana',
										'Ana',
										'artizART',
										'/demo/models/ana.glb',
										2400 / 1080
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Ana
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'debra',
										'Debra',
										'artizART',
										'/demo/models/debra.glb',
										1329 / 765
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Debra
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'colibri1',
										'Colibri 1',
										'artizART',
										'/demo/models/colibri1.glb',
										2400 / 1080
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Colibri 1
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'colibri2',
										'Colibri 2',
										'artizART',
										'/demo/models/colibri2.glb',
										2400 / 1080
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Colibri 2
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'EdiBuhai_1',
										'Edi Buhai 1',
										'Edi Buhai',
										'/demo/models/EdiBuhai_1.glb',
										1820 / 2730
									)}
								class="col-span-2 rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Edi Buhai 1
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'neam-furat-caciula-2',
										'Neam Furat Caciula 2',
										'artizART',
										'/demo/models/neam%20furat%20caciula%202.glb',
										2400 / 1080
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Caciula 2
							</button>
							<button
								type="button"
								onclick={() =>
									scanner.simulate(
										'neam-furat-caciula-3',
										'Neam Furat Caciula 3',
										'artizART',
										'/demo/models/neam%20furat%20caciula%203.glb',
										2400 / 1080
									)}
								class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 hover:bg-zinc-700"
							>
								Caciula 3
							</button>
							<button
								type="button"
								onclick={() => scanner.simulatePair('irlo1', 'irlo2')}
								class="col-span-2 rounded border border-emerald-500/35 bg-emerald-950/40 px-2 py-1.5 text-center font-bold text-emerald-300 hover:bg-emerald-900/50"
							>
								Simulate Seam Pair (IRLO 1 + 2)
							</button>
						</div>
					</div>

					<div class="mt-2.5 grid grid-cols-2 gap-1.5 border-t border-white/10 pt-2 text-[10px]">
						<a
							href="/demo-targets/printable-pair.html"
							target="_blank"
							rel="noreferrer"
							class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-white"
						>
							Rotation Sheet
						</a>
						<a
							href="/compile"
							class="rounded border border-white/10 bg-zinc-800/80 px-2 py-1 text-center font-medium text-zinc-200 transition-colors hover:bg-zinc-700 hover:text-white"
						>
							Target Compiler
						</a>
					</div>
				{/if}
			</aside>
		{/if}

		<!-- Bottom Card(s) for Detected Painting(s) (hidden while Calibrating) -->
		{#if !(isDev && calibrationMode)}
			{#if scanner.paintings.length === 1}
			{@const p = scanner.paintings[0]}
			{@const cfg = manifest ? resolveCanvasConfig(manifest, p.id) : null}
			{@const rotatedEdges = getRotatedEdgeLabels(cfg?.edges ?? DEFAULT_EDGES, p.snappedRotationDeg)}
			{@const lmDiag = cfg ? arDiagnostics?.landmarks?.[cfg.id] : undefined}
			<section
				class="fixed right-0 bottom-0 left-0 z-30 mx-auto max-w-xl px-3 pb-[max(0.9rem,env(safe-area-inset-bottom))]"
			>
				<div class="space-y-2.5 rounded-3xl border border-white/15 bg-zinc-950/90 p-4 backdrop-blur-xl">
					<div class="flex items-center justify-between gap-3">
						<div class="min-w-0">
							<div class="flex items-center gap-2">
								<p class="text-[11px] font-semibold tracking-wider text-sky-400 uppercase">
									{p.artist || manifest?.artist || 'IRLO'}
								</p>
								<span class="rounded-full bg-zinc-800 px-2 py-0.5 font-mono text-[10px] text-zinc-300">
									{p.snappedRotationDeg}° · Top {rotatedEdges.top}
								</span>
							</div>
							<h2 class="truncate text-lg font-bold text-white">{cfg?.name ?? p.title}</h2>
							{#if uploadedFilename}
								<p class="text-xs text-emerald-400">Custom 3D: {uploadedFilename}</p>
							{/if}
						</div>

						<button
							type="button"
							onclick={() => (selectedPainting = p)}
							class="flex shrink-0 items-center gap-2 rounded-2xl border border-sky-500/40 bg-sky-500/20 px-4 py-2.5 text-xs font-semibold text-sky-300 backdrop-blur-xl transition hover:bg-sky-500/30 active:scale-95"
						>
							<svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
								<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
								<polyline points="3.27 6.96 12 12.01 20.73 6.96" />
								<line x1="12" y1="22.08" x2="12" y2="12" />
							</svg>
							<span>Inspect 3D</span>
						</button>
					</div>

					{#if cfg?.landmarks && cfg.landmarks.length >= 4}
						<div class="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2.5 text-[11px]">
							<div class="inline-flex rounded-xl border border-white/10 bg-zinc-900 p-0.5">
								<button
									type="button"
									onclick={() => (alignmentMode = 'photo')}
									class="rounded-lg px-2.5 py-1 font-semibold transition-colors {alignmentMode === 'photo'
										? 'bg-emerald-500/25 text-emerald-200'
										: 'text-zinc-400 hover:text-white'}"
								>
									Photo Fit
								</button>
								<button
									type="button"
									onclick={() => (alignmentMode = 'landmarks')}
									class="rounded-lg px-2.5 py-1 font-semibold transition-colors {alignmentMode === 'landmarks'
										? 'bg-sky-500/25 text-sky-200'
										: 'text-zinc-400 hover:text-white'}"
								>
									Coord + Pixel ({cfg.landmarks.length} pts)
								</button>
							</div>

							<div class="flex items-center gap-2 font-mono text-[10px]">
								{#if lmDiag}
									<span class="rounded-lg bg-zinc-900 px-2 py-1 text-zinc-300">
										RMSE {lmDiag.activeRmsePx.toFixed(1)} px
									</span>
								{/if}
								<button
									type="button"
									onclick={() => (showLandmarkPins = !showLandmarkPins)}
									class="rounded-lg border px-2 py-1 font-semibold transition-colors {showLandmarkPins
										? 'border-amber-400/50 bg-amber-500/20 text-amber-200'
										: 'border-white/10 bg-zinc-900 text-zinc-400 hover:text-white'}"
								>
									Pins: {showLandmarkPins ? 'ON' : 'OFF'}
								</button>
							</div>
						</div>
					{/if}
				</div>
			</section>
		{:else if scanner.paintings.length > 1}
			<section
				class="fixed right-0 bottom-0 left-0 z-30 mx-auto max-w-3xl space-y-2 px-3 pb-[max(0.9rem,env(safe-area-inset-bottom))]"
			>
				{#if arDiagnostics?.activeSeam}
					{@const seam = arDiagnostics.activeSeam}
					<div
						class="flex items-center justify-between gap-2 rounded-2xl border px-3.5 py-2 text-xs backdrop-blur-xl {seam.isCompatible
							? 'border-emerald-400/40 bg-emerald-950/85 text-emerald-100'
							: 'border-rose-400/35 bg-zinc-950/90 text-zinc-200'}"
					>
						<div class="flex items-center gap-2 font-mono">
							<span
								class="rounded-md px-1.5 py-0.5 text-[10px] font-bold {seam.isCompatible
									? 'bg-emerald-500/25 text-emerald-300'
									: 'bg-rose-500/20 text-rose-300'}"
							>
								{seam.edgeA} ↔ {seam.edgeB} · {seam.isCompatible ? 'COMPATIBLE' : 'INCOMPATIBLE'}
							</span>
							<span class="text-[11px] font-semibold text-white">
								{seam.arrangementKey ?? 'Individual models'}
							</span>
						</div>
						<span class="truncate font-mono text-[10px] text-zinc-300">
							{seam.isCompatible
								? `gap ${(seam.gapRatio * 100).toFixed(0)}%`
								: seam.failureReasons[0] ?? 'mismatch'}
						</span>
					</div>
				{/if}
				<div class="flex gap-2.5 overflow-x-auto rounded-3xl border border-white/15 bg-zinc-950/90 p-3 backdrop-blur-xl">
					{#each scanner.paintings as p, idx (p.id)}
						{@const cfg = manifest ? resolveCanvasConfig(manifest, p.id) : null}
						{@const colorDot = idx === 0 ? 'bg-emerald-400' : idx === 1 ? 'bg-sky-400' : idx === 2 ? 'bg-violet-400' : 'bg-amber-400'}
						<div class="flex min-w-[210px] flex-1 items-center justify-between gap-2.5 rounded-2xl border border-white/10 bg-zinc-900/80 px-3.5 py-2.5">
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-1.5">
									<span class="h-2 w-2 rounded-full {colorDot}"></span>
									<p class="truncate text-[10px] font-semibold tracking-wider text-zinc-400 uppercase">
										{p.artist || 'IRLO'} · {p.snappedRotationDeg}°
									</p>
								</div>
								<h3 class="truncate text-sm font-bold text-white">{cfg?.name ?? p.title}</h3>
							</div>

							<button
								type="button"
								onclick={() => (selectedPainting = p)}
								class="rounded-xl border border-sky-500/40 bg-sky-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/30 active:scale-95"
							>
								3D
							</button>
						</div>
					{/each}
				</div>
			</section>
			{/if}
		{/if}

		<!-- Dev-only Calibration Controls Overlay (dynamically imported & omitted in production builds) -->
		{#if isDev && calibrationMode && activeCalSpec}
			{#await import('#lib/calibration/CalibrationPanel.svelte') then mod}
				{@const CalibrationPanel = mod.default}
				<CalibrationPanel
					targets={calibrationTargets}
					selectedTargetId={calibrationTargetId}
					spec={activeCalSpec}
					wireframe={calibrationWireframe}
					opacity={calibrationOpacity}
					gestureMode={calibrationGestureMode}
					canUndo={(calibrationUndoStacks[calibrationTargetId]?.length ?? 0) > 0}
					saving={calibrationSaving}
					statusMessage={calibrationStatus}
					onSelectTarget={(id) => {
						calibrationTargetId = id;
						ensureCalibrationDraft(id);
					}}
					onBeginEdit={() => pushUndoSnapshot(calibrationTargetId)}
					onChangeSpec={handleCalibrationSpecChange}
					onChangeGestureMode={(m) => (calibrationGestureMode = m)}
					onToggleWireframe={(next) => (calibrationWireframe = next)}
					onChangeOpacity={(next) => (calibrationOpacity = next)}
					onUndo={handleCalibrationUndo}
					onReset={handleCalibrationReset}
					onCopyJson={handleCalibrationCopyJson}
					onSave={handleCalibrationSave}
					onClose={() => (calibrationMode = false)}
				/>
			{/await}
		{/if}

	<!-- Center Camera States (When not running / needing gesture / error) -->
	{#if !running}
		{#if scanner.status === 'starting_camera'}
			<div class="pointer-events-none fixed inset-0 z-20 flex items-center justify-center px-4">
				<div class="flex items-center gap-3 rounded-full border border-white/20 bg-zinc-950/80 px-5 py-2.5 text-sm font-medium text-white shadow-2xl backdrop-blur-xl">
					<span class="h-3.5 w-3.5 animate-spin rounded-full border-2 border-brand-accent border-t-transparent"></span>
					<span>Starting camera…</span>
				</div>
			</div>
		{:else if scanner.status === 'permission_denied'}
			<div class="fixed inset-0 z-20 flex items-center justify-center px-6">
				<div class="w-full max-w-xs rounded-3xl border border-white/15 bg-zinc-950/90 p-6 text-center text-white shadow-2xl backdrop-blur-xl">
					<div class="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/20 text-rose-300">
						<svg class="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
							<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
						</svg>
					</div>
					<p class="font-display text-xl uppercase tracking-wide">Camera Access Needed</p>
					<p class="mt-2 text-xs text-zinc-300">Please enable camera permission in your browser settings to scan paintings.</p>
					<button
						type="button"
						onclick={startScanner}
						class="mt-5 w-full rounded-full bg-white py-2.5 text-sm font-semibold text-black transition-transform active:scale-95"
					>
						Try Again
					</button>
				</div>
			</div>
		{:else if scanner.status === 'no_camera'}
			<div class="fixed inset-0 z-20 flex items-center justify-center px-6">
				<div class="w-full max-w-xs rounded-3xl border border-white/15 bg-zinc-950/90 p-6 text-center text-white shadow-2xl backdrop-blur-xl">
					<p class="font-display text-xl uppercase tracking-wide">Camera Unavailable</p>
					<p class="mt-2 text-xs text-zinc-300">{scanner.errorMessage || 'Camera API requires HTTPS on a supported device.'}</p>
				</div>
			</div>
		{:else if scanner.status === 'idle'}
			<div class="fixed inset-0 z-20 flex items-center justify-center px-4">
				<button
					type="button"
					onclick={startScanner}
					class="flex items-center gap-2.5 rounded-full bg-white px-6 py-3.5 text-base font-semibold text-black shadow-2xl transition-transform active:scale-95"
				>
					<svg class="h-5 w-5 text-brand-purple" fill="none" stroke="currentColor" viewBox="0 0 24 24">
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
						<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
					</svg>
					<span>Tap to enable camera</span>
				</button>
			</div>
		{/if}
	{/if}

	<!-- 3D Full-screen Inspector & File Drop Modal -->
	{#if selectedPainting}
		{@const cfg = manifest ? resolveCanvasConfig(manifest, selectedPainting.id) : null}
		<Model3DModal
			paintingId={cfg?.id ?? selectedPainting.id}
			title={cfg?.name ?? selectedPainting.title}
			artist={selectedPainting.artist || manifest?.artist || 'IRLO'}
			customModelUrl={cfg?.singleModel.url ?? selectedPainting.modelUrl}
			userModel={uploadedModel}
			onClose={() => (selectedPainting = null)}
			{onModelUploaded}
		/>
	{/if}

	<!-- Help trigger button (re-open Romanian tutorial anytime) -->
	<button
		type="button"
		onclick={() => (showTutorial = true)}
		aria-label="Cum funcționează"
		title="Cum funcționează"
		class="fixed right-4 bottom-24 z-30 flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-zinc-950/80 text-sm font-bold text-white shadow-lg backdrop-blur-md transition hover:border-lime-400 hover:text-lime-400"
	>
		?
	</button>

	<!-- Tutorial modal în limba română (first visit) -->
	{#if showTutorial}
		<div
			class="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-5 backdrop-blur-md"
			role="dialog"
			aria-modal="true"
			aria-label="Ghid rapid de utilizare"
		>
			<div class="max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-3xl border border-white/15 bg-zinc-950 p-6 text-white shadow-2xl">
				<span class="inline-block rounded-full bg-[#97d700] px-3 py-1 text-[10px] font-bold tracking-widest text-black uppercase">
					STREET smART ARAD &bull; VERSIUNE BETA
				</span>
				<h2 class="mt-3 text-xl font-bold leading-snug">Cum folosești experiența AR 3D</h2>
				<p class="mt-1.5 text-xs leading-relaxed text-zinc-300">
					Descoperă muralele din Arad în realitate augmentată direct de pe telefon.
				</p>
				<ol class="mt-4 space-y-3 text-xs leading-relaxed text-zinc-200">
					<li class="flex items-start gap-3">
						<span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#97d700]/60 bg-[#97d700]/15 font-bold text-[#97d700]">1</span>
						<span><strong class="text-white">Permite accesul la cameră:</strong> Apasă butonul de pornire a camerei și acceptă permisiunea browserului.</span>
					</li>
					<li class="flex items-start gap-3">
						<span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#97d700]/60 bg-[#97d700]/15 font-bold text-[#97d700]">2</span>
						<span><strong class="text-white">Îndreaptă telefonul spre mural:</strong> Stai cu fața spre perete și încadrează lucrarea în ecran.</span>
					</li>
					<li class="flex items-start gap-3">
						<span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#97d700]/60 bg-[#97d700]/15 font-bold text-[#97d700]">3</span>
						<span><strong class="text-white">Mișcă-te stânga–dreapta:</strong> După recunoaștere, elementele 3D ies în relief și își schimbă perspectiva pe măsură ce te deplasezi.</span>
					</li>
					<li class="flex items-start gap-3">
						<span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[#97d700]/60 bg-[#97d700]/15 font-bold text-[#97d700]">4</span>
						<span><strong class="text-white">Salvează și explorează:</strong> Muralele scanate se salvează automat în colecția ta. Poți redeschide acest ghid oricând din butonul <strong>?</strong>.</span>
					</li>
				</ol>
				<div class="mt-4 rounded-xl border border-[#97d700]/35 bg-[#97d700]/10 p-3 text-xs leading-relaxed text-zinc-200">
					<strong class="mb-1 block text-[#97d700]">Versiune BETA &mdash; Așteptăm feedback-ul tău!</strong>
					Aceasta este o versiune de test aflată în dezvoltare. Spune-ne ce a mers, ce poate fi îmbunătățit și dă-ne exemple despre cum ți-ar plăcea să interacționezi cu muralele (animații, efecte sonore, povești audio, mini-jocuri AR, filtre etc.).
				</div>
				<button
					type="button"
					onclick={dismissTutorial}
					class="mt-4 w-full rounded-xl bg-[#97d700] py-3 text-sm font-bold text-black transition active:scale-95"
				>
					Am înțeles, începe &rarr;
				</button>
			</div>
		</div>
	{/if}
</main>
