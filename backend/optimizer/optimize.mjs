import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Logger, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import {
	dedup,
	meshopt,
	prune,
	quantize,
	simplify,
	textureCompress,
	weld
} from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

const TIER_CONFIG = {
	tiny: { targetTriangles: 5000, maxTextureSize: 512, simplifyError: 0.25, meshoptLevel: 'high' },
	mid: { targetTriangles: 35000, maxTextureSize: 1024, simplifyError: 0.05, meshoptLevel: 'medium' },
	high: { targetTriangles: 80000, maxTextureSize: 2048, simplifyError: 0.01, meshoptLevel: 'medium' }
};

function hasToktx() {
	try {
		const res = spawnSync('toktx', ['--version'], { stdio: 'ignore' });
		return res.status === 0;
	} catch {
		return false;
	}
}

function countTriangles(doc) {
	let triangles = 0;
	for (const mesh of doc.getRoot().listMeshes()) {
		for (const prim of mesh.listPrimitives()) {
			const indices = prim.getIndices();
			if (indices) {
				triangles += Math.floor(indices.getCount() / 3);
			} else {
				const pos = prim.getAttribute('POSITION');
				if (pos) triangles += Math.floor(pos.getCount() / 3);
			}
		}
	}
	return triangles;
}

function dropUnusedPbrMaps(doc) {
	for (const mat of doc.getRoot().listMaterials()) {
		const emissive = mat.getEmissiveFactor();
		if (emissive && emissive[0] === 0 && emissive[1] === 0 && emissive[2] === 0) {
			mat.setEmissiveTexture(null);
		}
		if (mat.getOcclusionStrength() === 0) {
			mat.setOcclusionTexture(null);
		}
		const baseAlpha = mat.getAlphaMode();
		if (baseAlpha === 'OPAQUE' && mat.getNormalScale() === 0) {
			mat.setNormalTexture(null);
		}
	}
}

async function loadSharp() {
	try {
		const mod = await import('sharp');
		return mod.default || mod;
	} catch {
		return null;
	}
}

async function buildVariant(io, sharpEncoder, inputPath, outputPath, tierName, toktxAvailable) {
	const cfg = TIER_CONFIG[tierName];
	const doc = await io.read(inputPath);
	doc.setLogger(new Logger(Logger.Verbosity.ERROR));

	dropUnusedPbrMaps(doc);
	await doc.transform(dedup(), prune());

	const srcTriangles = countTriangles(doc);
	if (srcTriangles > cfg.targetTriangles && srcTriangles > 0) {
		const ratio = Math.max(0.02, Math.min(1, cfg.targetTriangles / srcTriangles));
		await doc.transform(
			weld({ tolerance: 0.0005 }),
			simplify({
				simplifier: MeshoptSimplifier,
				ratio,
				error: cfg.simplifyError,
				lockBorder: false
			})
		);
	}

	if (sharpEncoder && doc.getRoot().listTextures().length > 0) {
		await doc.transform(
			textureCompress({
				encoder: sharpEncoder,
				targetFormat: 'webp',
				resize: [cfg.maxTextureSize, cfg.maxTextureSize]
			})
		);
	}

	await doc.transform(
		prune(),
		quantize(),
		meshopt({
			encoder: MeshoptEncoder,
			level: cfg.meshoptLevel
		})
	);

	const outTriangles = countTriangles(doc);
	await io.write(outputPath, doc);

	let usedKtx2 = false;
	if (toktxAvailable && doc.getRoot().listTextures().length > 0) {
		try {
			const ktxTmp = `${outputPath}.ktx2tmp.glb`;
			execFileSync('npx', [
				'--no-install',
				'gltf-transform',
				'etc1s',
				outputPath,
				ktxTmp,
				'--slots',
				'baseColorTexture,metallicRoughnessTexture,normalTexture'
			], { stdio: 'ignore' });
			if (fs.existsSync(ktxTmp) && fs.statSync(ktxTmp).size > 0) {
				fs.renameSync(ktxTmp, outputPath);
				usedKtx2 = true;
			}
		} catch {
			// Keep WebP-compressed textures if KTX2 CLI conversion is unavailable
		}
	}

	const stats = fs.statSync(outputPath);
	return {
		filename: path.basename(outputPath),
		bytes: stats.size,
		triangles: outTriangles,
		ktx2: usedKtx2
	};
}

async function main() {
	const [, , inputPath, outputDir, hashPrefix] = process.argv;
	if (!inputPath || !outputDir || !hashPrefix) {
		console.error('Usage: node optimize.mjs <input.glb> <output_dir> <hash_prefix>');
		process.exit(2);
	}

	fs.mkdirSync(outputDir, { recursive: true });

	await MeshoptDecoder.ready;
	await MeshoptEncoder.ready;
	await MeshoptSimplifier.ready;

	const io = new NodeIO()
		.setLogger(new Logger(Logger.Verbosity.ERROR))
		.registerExtensions(ALL_EXTENSIONS)
		.registerDependencies({
			'meshopt.decoder': MeshoptDecoder,
			'meshopt.encoder': MeshoptEncoder
		});

	const srcDoc = await io.read(inputPath);
	const originalTriangles = countTriangles(srcDoc);
	const sharpEncoder = await loadSharp();
	const toktxAvailable = hasToktx();

	const variants = {};
	let anyKtx2 = false;

	for (const tier of ['tiny', 'mid', 'high']) {
		const outPath = path.join(outputDir, `${hashPrefix}_${tier}.glb`);
		const result = await buildVariant(io, sharpEncoder, inputPath, outPath, tier, toktxAvailable);
		if (result.ktx2) anyKtx2 = true;
		variants[tier] = {
			filename: result.filename,
			bytes: result.bytes,
			triangles: result.triangles
		};
	}

	process.stdout.write(
		JSON.stringify({
			original_triangles: originalTriangles,
			ktx2: anyKtx2,
			variants
		})
	);
}

main().catch((err) => {
	console.error(err?.stack || String(err));
	process.exit(1);
});
