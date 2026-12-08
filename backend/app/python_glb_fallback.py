"""Sandboxed Python fallback when Node gltf-transform dependencies are unavailable."""

import io
import json
import os
import struct
import sys
from pathlib import Path
from PIL import Image

TIER_MAX_TEX = {"tiny": 512, "mid": 1024, "high": 2048}


def _count_triangles(gltf: dict) -> int:
    accessors = gltf.get("accessors", [])
    tris = 0
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            idx = prim.get("indices")
            if idx is not None and 0 <= idx < len(accessors):
                tris += accessors[idx].get("count", 0) // 3
            else:
                pos = prim.get("attributes", {}).get("POSITION")
                if pos is not None and 0 <= pos < len(accessors):
                    tris += accessors[pos].get("count", 0) // 3
    return tris


def _repack_glb(gltf: dict, bin_blob: bytes, max_tex: int) -> bytes:
    gltf_copy = json.loads(json.dumps(gltf))
    bvs = gltf_copy.get("bufferViews", [])
    images = gltf_copy.get("images", [])

    if not images or not bvs:
        json_bytes = json.dumps(gltf_copy, separators=(",", ":")).encode("utf-8")
        json_pad = (4 - (len(json_bytes) % 4)) % 4
        json_bytes += b" " * json_pad
        bin_pad = (4 - (len(bin_blob) % 4)) % 4
        bin_padded = bin_blob + (b"\x00" * bin_pad)
        total_len = 12 + 8 + len(json_bytes) + (8 + len(bin_padded) if bin_padded else 0)
        out = bytearray(struct.pack("<4sII", b"glTF", 2, total_len))
        out += struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
        if bin_padded:
            out += struct.pack("<II", len(bin_padded), 0x004E4942) + bin_padded
        return bytes(out)

    # Rebuild bufferViews cleanly while downscaling embedded images
    new_bin = bytearray()
    for idx, bv in enumerate(bvs):
        offset = bv.get("byteOffset", 0)
        length = bv["byteLength"]
        chunk = bin_blob[offset : offset + length]

        img_match = next((im for im in images if im.get("bufferView") == idx), None)
        if img_match is not None:
            try:
                pil_img = Image.open(io.BytesIO(chunk))
                if max(pil_img.size) > max_tex:
                    pil_img.thumbnail((max_tex, max_tex), Image.Resampling.LANCZOS)
                if pil_img.mode in ("RGBA", "LA", "P"):
                    pil_img = pil_img.convert("RGB")
                buf = io.BytesIO()
                pil_img.save(buf, format="JPEG", quality=82, optimize=True)
                chunk = buf.getvalue()
                img_match["mimeType"] = "image/jpeg"
            except Exception:
                pass

        while len(new_bin) % 4 != 0:
            new_bin.append(0)
        bv["byteOffset"] = len(new_bin)
        bv["byteLength"] = len(chunk)
        new_bin.extend(chunk)

    while len(new_bin) % 4 != 0:
        new_bin.append(0)
    if gltf_copy.get("buffers"):
        gltf_copy["buffers"][0]["byteLength"] = len(new_bin)

    json_bytes = json.dumps(gltf_copy, separators=(",", ":")).encode("utf-8")
    json_pad = (4 - (len(json_bytes) % 4)) % 4
    json_bytes += b" " * json_pad

    total_len = 12 + 8 + len(json_bytes) + 8 + len(new_bin)
    out = bytearray(struct.pack("<4sII", b"glTF", 2, total_len))
    out += struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
    out += struct.pack("<II", len(new_bin), 0x004E4942) + new_bin
    return bytes(out)


def main() -> None:
    if len(sys.argv) < 4:
        sys.exit(2)
    input_path, output_dir, hash_prefix = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3]
    output_dir.mkdir(parents=True, exist_ok=True)
    raw = input_path.read_bytes()

    magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError("Invalid GLB")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    gltf = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_blob = b""
    bin_offset = 20 + json_len
    if bin_offset + 8 <= len(raw):
        bin_len, bin_type = struct.unpack_from("<II", raw, bin_offset)
        bin_blob = raw[bin_offset + 8 : bin_offset + 8 + bin_len]

    src_tris = _count_triangles(gltf)
    variants = {}
    for tier, max_tex in TIER_MAX_TEX.items():
        out_bytes = _repack_glb(gltf, bin_blob, max_tex)
        out_name = f"{hash_prefix}_{tier}.glb"
        (output_dir / out_name).write_bytes(out_bytes)
        variants[tier] = {"filename": out_name, "bytes": len(out_bytes), "triangles": src_tris}

    sys.stdout.write(
        json.dumps({"original_triangles": src_tris, "ktx2": False, "variants": variants})
    )


if __name__ == "__main__":
    main()
