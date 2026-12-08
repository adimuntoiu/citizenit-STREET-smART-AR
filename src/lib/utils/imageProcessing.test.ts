import { describe, it, expect } from 'vitest';
import {
	validateImageFile,
	validateModelFile,
	validateGlbHeader,
	validateGlbFile,
	calculateDownscaleDimensions,
	MAX_IMAGE_SIZE_MB,
	MAX_MODEL_SIZE_MB
} from './imageProcessing';

function makeGlbBytes(declaredLength = 24, version = 2): Uint8Array {
	const buf = new ArrayBuffer(24);
	const view = new DataView(buf);
	// "glTF"
	view.setUint8(0, 0x67);
	view.setUint8(1, 0x6c);
	view.setUint8(2, 0x54);
	view.setUint8(3, 0x46);
	view.setUint32(4, version, true);
	view.setUint32(8, declaredLength, true);
	return new Uint8Array(buf);
}

describe('imageProcessing validation', () => {
	it('accepts valid JPEG, PNG, and WebP files under 10MB', () => {
		const jpg = new File(['fake-jpg-content'], 'test.jpg', { type: 'image/jpeg' });
		const png = new File(['fake-png-content'], 'test.png', { type: 'image/png' });
		const webp = new File(['fake-webp-content'], 'test.webp', { type: 'image/webp' });

		expect(validateImageFile(jpg).valid).toBe(true);
		expect(validateImageFile(png).valid).toBe(true);
		expect(validateImageFile(webp).valid).toBe(true);
	});

	it('rejects unsupported image types', () => {
		const pdf = new File(['fake-pdf'], 'document.pdf', { type: 'application/pdf' });
		const res = validateImageFile(pdf);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('Supported formats: JPG, PNG, WebP');
	});

	it('rejects image files exceeding size limit', () => {
		// Mock a large file by overriding size
		const largeFile = new File(['data'], 'huge.jpg', { type: 'image/jpeg' });
		Object.defineProperty(largeFile, 'size', { value: 12 * 1024 * 1024 });

		const res = validateImageFile(largeFile, MAX_IMAGE_SIZE_MB);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('exceeds maximum allowed limit');
	});

	it('accepts .glb model files under 25MB', () => {
		const glb = new File(['glTF binary data'], 'model.glb', { type: 'model/gltf-binary' });
		const res = validateModelFile(glb);
		expect(res.valid).toBe(true);
	});

	it('rejects non-.glb 3D files', () => {
		const obj = new File(['obj content'], 'model.obj', { type: 'text/plain' });
		const res = validateModelFile(obj);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('Only binary glTF (.glb) is supported');
	});

	it('rejects model files exceeding size limit', () => {
		const largeModel = new File(['model data'], 'heavy.glb');
		Object.defineProperty(largeModel, 'size', { value: 30 * 1024 * 1024 });

		const res = validateModelFile(largeModel, MAX_MODEL_SIZE_MB);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('exceeds maximum allowed limit');
	});

	it('rejects empty model files', () => {
		const empty = new File([], 'empty.glb', { type: 'model/gltf-binary' });
		const res = validateModelFile(empty);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('empty');
	});
});

describe('GLB binary header validation', () => {
	it('accepts valid glTF 2.0 binary headers', () => {
		const bytes = makeGlbBytes(24, 2);
		expect(validateGlbHeader(bytes, 24).valid).toBe(true);
	});

	it('rejects buffers shorter than 12 bytes', () => {
		const res = validateGlbHeader(new Uint8Array(8));
		expect(res.valid).toBe(false);
		expect(res.error).toContain('too small');
	});

	it('rejects non-glTF magic bytes', () => {
		const bytes = new TextEncoder().encode('NOT_A_GLB_FILE_DATA');
		const res = validateGlbHeader(bytes, bytes.byteLength);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('missing glTF binary header');
	});

	it('rejects unsupported glTF binary versions', () => {
		const bytes = makeGlbBytes(24, 1);
		const res = validateGlbHeader(bytes, 24);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('Unsupported glTF binary version');
	});

	it('rejects corrupted header lengths exceeding file size', () => {
		const bytes = makeGlbBytes(1024, 2);
		const res = validateGlbHeader(bytes, 24);
		expect(res.valid).toBe(false);
		expect(res.error).toContain('corrupted');
	});

	it('validates a File via validateGlbFile and rejects spoofed .glb text files', async () => {
		const validBytes = makeGlbBytes(24, 2);
		const validFile = new File([validBytes.buffer as ArrayBuffer], 'sculpture.glb', {
			type: 'model/gltf-binary'
		});
		expect((await validateGlbFile(validFile)).valid).toBe(true);

		const spoofed = new File(['plain text pretending to be glb'], 'fake.glb', {
			type: 'model/gltf-binary'
		});
		const spoofRes = await validateGlbFile(spoofed);
		expect(spoofRes.valid).toBe(false);
		expect(spoofRes.error).toContain('missing glTF binary header');
	});
});

describe('calculateDownscaleDimensions', () => {
	it('preserves dimensions if already below maxSide', () => {
		const dims = calculateDownscaleDimensions(1200, 800, 2048);
		expect(dims).toEqual({ width: 1200, height: 800 });
	});

	it('scales down landscape images so width equals maxSide', () => {
		const dims = calculateDownscaleDimensions(4096, 2048, 2048);
		expect(dims.width).toBe(2048);
		expect(dims.height).toBe(1024);
	});

	it('scales down portrait images so height equals maxSide', () => {
		const dims = calculateDownscaleDimensions(2000, 4000, 2000);
		expect(dims.width).toBe(1000);
		expect(dims.height).toBe(2000);
	});

	it('handles thumbnail sizing (400px)', () => {
		const dims = calculateDownscaleDimensions(1600, 1200, 400);
		expect(dims.width).toBe(400);
		expect(dims.height).toBe(300);
	});

	it('handles zero or negative dimensions safely', () => {
		expect(calculateDownscaleDimensions(0, 0, 2048)).toEqual({ width: 0, height: 0 });
	});
});
