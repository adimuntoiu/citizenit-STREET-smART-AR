/**
 * optimize_glb.mjs — Pure Node.js Meshopt decimation + compression (zero sharp dependency).
 * Decimates a prepared bas-relief GLB to targetTriangles using MeshoptSimplifier and
 * writes a compact mobile-ready GLB with quantized/compacted geometry.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Logger, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

async function main() {
	const [, , inputPath, outputPath, targetTrisArg] = process.argv;
	if (!inputPath || !outputPath) {
		console.error('Usage: node optimize_glb.mjs <input.glb> <output.glb> [targetTriangles=45000]');
		process.exit(2);
	}
	const targetTriangles = Number(targetTrisArg || 45000);

	await MeshoptDecoder.ready;
	await MeshoptEncoder.ready;
	await MeshoptSimplifier.ready;

	const io = new NodeIO()
		.setLogger(new Logger(Logger.Verbosity.WARN))
		.registerExtensions(ALL_EXTENSIONS)
		.registerDependencies({
			'meshopt.decoder': MeshoptDecoder,
			'meshopt.encoder': MeshoptEncoder
		});

	const doc = await io.read(inputPath);
	const mesh = doc.getRoot().listMeshes()[0];
	const prim = mesh.listPrimitives()[0];

	const posAcc = prim.getAttribute('POSITION');
	const nrmAcc = prim.getAttribute('NORMAL');
	const uvAcc = prim.getAttribute('TEXCOORD_0');
	const idxAcc = prim.getIndices();

	const posArr = new Float32Array(posAcc.getArray());
	const nrmArr = nrmAcc ? new Float32Array(nrmAcc.getArray()) : null;
	const uvArr = uvAcc ? new Float32Array(uvAcc.getArray()) : null;
	const idxArr = new Uint32Array(idxAcc.getArray());

	const srcTris = Math.floor(idxArr.length / 3);
	const targetIndexCount = Math.min(idxArr.length, Math.max(3000, targetTriangles * 3));

	// Simplify topology using MeshoptSimplifier (sloppy fallback if error bound is tight)
	let [simpIdx, err] = MeshoptSimplifier.simplify(
		idxArr,
		posArr,
		3,
		targetIndexCount,
		0.03
	);
	if (simpIdx.length > targetIndexCount * 1.35) {
		[simpIdx, err] = MeshoptSimplifier.simplify(
			idxArr,
			posArr,
			3,
			targetIndexCount,
			0.12
		);
	}

	// Compact vertex buffers to only vertices referenced by simpIdx
	const remap = new Int32Array(posArr.length / 3).fill(-1);
	let uniqueCount = 0;
	for (let i = 0; i < simpIdx.length; i++) {
		const v = simpIdx[i];
		if (remap[v] === -1) remap[v] = uniqueCount++;
	}

	const newPos = new Float32Array(uniqueCount * 3);
	const newNrm = nrmArr ? new Float32Array(uniqueCount * 3) : null;
	const newUv = uvArr ? new Float32Array(uniqueCount * 2) : null;
	for (let oldV = 0; oldV < remap.length; oldV++) {
		const newV = remap[oldV];
		if (newV === -1) continue;
		newPos[newV * 3] = posArr[oldV * 3];
		newPos[newV * 3 + 1] = posArr[oldV * 3 + 1];
		newPos[newV * 3 + 2] = posArr[oldV * 3 + 2];
		if (newNrm && nrmArr) {
			newNrm[newV * 3] = nrmArr[oldV * 3];
			newNrm[newV * 3 + 1] = nrmArr[oldV * 3 + 1];
			newNrm[newV * 3 + 2] = nrmArr[oldV * 3 + 2];
		}
		if (newUv && uvArr) {
			newUv[newV * 2] = uvArr[oldV * 2];
			newUv[newV * 2 + 1] = uvArr[oldV * 2 + 1];
		}
	}

	// Use Uint16 indices if uniqueCount <= 65535 (saves 50% index size!)
	const newIdx = uniqueCount <= 65535 ? new Uint16Array(simpIdx.length) : new Uint32Array(simpIdx.length);
	for (let i = 0; i < simpIdx.length; i++) {
		newIdx[i] = remap[simpIdx[i]];
	}

	posAcc.setArray(newPos);
	if (nrmAcc && newNrm) nrmAcc.setArray(newNrm);
	if (uvAcc && newUv) uvAcc.setArray(newUv);
	idxAcc.setArray(newIdx);

	// Enable EXT_meshopt_compression on output
	doc.createExtension(EXTMeshoptCompression)
		.setRequired(true)
		.setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });

	fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
	await io.write(outputPath, doc);

	const outTris = Math.floor(newIdx.length / 3);
	const bytes = fs.statSync(outputPath).size;
	console.log(
		`Optimized ${path.basename(outputPath)}: ${srcTris.toLocaleString()} -> ${outTris.toLocaleString()} tris | ${uniqueCount.toLocaleString()} verts | err=${err.toFixed(4)} | ${(bytes / 1024 / 1024).toFixed(2)} MB`
	);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
