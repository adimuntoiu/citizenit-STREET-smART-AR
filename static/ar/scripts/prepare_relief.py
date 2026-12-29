"""
prepare_relief.py — Converts a raw Meshy image-to-3D GLB into a wall-flush bas-relief GLB:
  1. Optional axis rotation (if a Meshy export faces ±X or ±Y instead of +Z)
  2. Discards hallucinated back-shell triangles (all 3 verts behind z_clip and facing -Z)
     and flattens any remaining rear boundary vertices flush onto Z = 0
  3. Centers XY at (0, 0), normalizes X width to 1.0 unit (preserving Y aspect),
     and scales front relief depth to target_depth (default 0.16 of mural width)
  4. Resizes embedded textures to max_tex_size (JPEG/PNG) and forces matte mural PBR defaults
"""
import argparse, io, json, os, struct
import numpy as np
from PIL import Image


def read_glb(path):
    with open(path, "rb") as f:
        magic, version, length = struct.unpack("<4sII", f.read(12))
        assert magic == b"glTF", "Not a valid GLB"
        c0_len, c0_type = struct.unpack("<I4s", f.read(8))
        gltf = json.loads(f.read(c0_len).decode("utf-8"))
        c1_len, c1_type = struct.unpack("<I4s", f.read(8))
        bin_data = f.read(c1_len)
    return gltf, bin_data


def get_accessor(gltf, bin_data, idx):
    acc = gltf["accessors"][idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    cnt = acc["count"]
    ctype = acc["componentType"]
    dtype = {5126: np.float32, 5125: np.uint32, 5123: np.uint16, 5121: np.uint8}[ctype]
    itemsize = np.dtype(dtype).itemsize
    ncomp = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}[acc["type"]]
    stride = bv.get("byteStride", 0)
    elem_bytes = itemsize * ncomp
    if stride and stride > elem_bytes:
        raw = np.frombuffer(bin_data, dtype=np.uint8, count=cnt * stride, offset=off).reshape(cnt, stride)
        arr = np.frombuffer(np.ascontiguousarray(raw[:, :elem_bytes]), dtype=dtype).copy()
    else:
        arr = np.frombuffer(bin_data, dtype=dtype, count=cnt * ncomp, offset=off).copy()
    return arr.reshape(cnt, ncomp) if ncomp > 1 else arr


def pad4(b: bytes, pad_byte=b"\x00") -> bytes:
    rem = len(b) % 4
    return b if rem == 0 else b + pad_byte * (4 - rem)


def process_relief(in_path, out_path, rot_x=0.0, rot_y=0.0, z_clip_frac=0.45,
                   y_clip_min_frac=0.0, scale_xy=1.0, offset_x=0.0, offset_y=0.0,
                   target_depth=0.09, max_tex_size=1024, drop_mr_tex=True):
    gltf, bin_data = read_glb(in_path)
    prim = gltf["meshes"][0]["primitives"][0]
    pos = get_accessor(gltf, bin_data, prim["attributes"]["POSITION"]).astype(np.float32)
    nrm = get_accessor(gltf, bin_data, prim["attributes"]["NORMAL"]).astype(np.float32)
    uv = get_accessor(gltf, bin_data, prim["attributes"]["TEXCOORD_0"]).astype(np.float32)
    idx = get_accessor(gltf, bin_data, prim["indices"]).astype(np.uint32).reshape(-1, 3)

    # 1. Optional axis rotation
    if abs(rot_y) > 1e-3:
        rad = np.radians(rot_y)
        c, s = np.cos(rad), np.sin(rad)
        R = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=np.float32)
        pos = pos @ R.T
        nrm = nrm @ R.T
    if abs(rot_x) > 1e-3:
        rad = np.radians(rot_x)
        c, s = np.cos(rad), np.sin(rad)
        R = np.array([[1, 0, 0], [0, c, -s], [0, s, c]], dtype=np.float32)
        pos = pos @ R.T
        nrm = nrm @ R.T

    # Measure full raw XY bounds BEFORE trimming bottom pedestal so normalization stays anchored to full mural
    full_xmin, full_xmax = float(pos[:, 0].min()), float(pos[:, 0].max())
    full_ymin, full_ymax = float(pos[:, 1].min()), float(pos[:, 1].max())
    width_x = max(1e-6, full_xmax - full_xmin)
    cx = 0.5 * (full_xmin + full_xmax)
    cy = 0.5 * (full_ymin + full_ymax)

    # 2. Clip hallucinated Meshy back-shell AND optional bottom pedestal
    z_min, z_max = float(pos[:, 2].min()), float(pos[:, 2].max())
    z_cut = z_min + (z_max - z_min) * z_clip_frac
    y_cut = full_ymin + (full_ymax - full_ymin) * y_clip_min_frac

    tri_z = pos[idx, 2]
    tri_y = pos[idx, 1]
    tri_nz = nrm[idx, 2]
    keep_tri = ((tri_z.max(axis=1) > z_cut) | (tri_nz.mean(axis=1) > 0.15)) & (tri_y.min(axis=1) >= y_cut)
    idx = idx[keep_tri]

    # Compact vertex buffer to only referenced vertices
    used_verts, inv = np.unique(idx.ravel(), return_inverse=True)
    pos = pos[used_verts]
    nrm = nrm[used_verts]
    uv = uv[used_verts]
    idx = inv.astype(np.uint32).reshape(-1, 3)

    # Flatten vertices behind z_cut flush onto z_cut (wall contact plane)
    back_mask = pos[:, 2] < z_cut
    pos[back_mask, 2] = z_cut

    # 3. Normalize using full-mural XY reference + optional fine landmark scale/offset
    zmin_new, zmax_new = float(pos[:, 2].min()), float(pos[:, 2].max())

    pos[:, 0] = ((pos[:, 0] - cx) / width_x) * scale_xy + offset_x
    pos[:, 1] = ((pos[:, 1] - cy) / width_x) * scale_xy + offset_y
    depth_span = max(1e-6, zmax_new - zmin_new)
    pos[:, 2] = ((pos[:, 2] - zmin_new) / depth_span) * target_depth

    # Renormalize vertex normals to match compressed Z scale
    z_ratio = (target_depth / depth_span) * width_x
    nrm[:, 2] = nrm[:, 2] / max(0.2, z_ratio)
    nlen = np.linalg.norm(nrm, axis=1, keepdims=True)
    nrm = nrm / np.maximum(1e-6, nlen)

    # 4. Resize & compress embedded textures
    src_images = gltf.get("images", [])
    src_bvs = gltf.get("bufferViews", [])
    mat0 = gltf.get("materials", [{}])[0]
    pbr = mat0.get("pbrMetallicRoughness", {})

    def extract_and_resize_img(img_idx, max_sz, fmt="JPEG", quality=86):
        im_def = src_images[img_idx]
        bv = src_bvs[im_def["bufferView"]]
        raw = bin_data[bv.get("byteOffset", 0) : bv.get("byteOffset", 0) + bv["byteLength"]]
        im = Image.open(io.BytesIO(raw)).convert("RGB")
        if max(im.size) > max_sz:
            im.thumbnail((max_sz, max_sz), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        if fmt == "JPEG":
            im.save(buf, format="JPEG", quality=quality, optimize=True)
            return buf.getvalue(), "image/jpeg"
        else:
            im.save(buf, format="PNG", optimize=True)
            return buf.getvalue(), "image/png"

    def get_tex_img_idx(t_idx):
        t = gltf["textures"][t_idx]
        if "source" in t:
            return t["source"]
        return t.get("extensions", {}).get("EXT_texture_webp", {}).get("source", 0)

    tex_entries = []  # (bytes, mime, slot)
    if "baseColorTexture" in pbr:
        t_idx = pbr["baseColorTexture"]["index"]
        img_i = get_tex_img_idx(t_idx)
        b, m = extract_and_resize_img(img_i, max_tex_size, "JPEG", 88)
        tex_entries.append((b, m, "baseColor"))
    if "normalTexture" in mat0:
        t_idx = mat0["normalTexture"]["index"]
        img_i = get_tex_img_idx(t_idx)
        b, m = extract_and_resize_img(img_i, min(max_tex_size, 1024), "JPEG", 85)
        tex_entries.append((b, m, "normal"))
    if not drop_mr_tex and "metallicRoughnessTexture" in pbr:
        t_idx = pbr["metallicRoughnessTexture"]["index"]
        img_i = get_tex_img_idx(t_idx)
        b, m = extract_and_resize_img(img_i, 512, "JPEG", 82)
        tex_entries.append((b, m, "mr"))

    # Assemble clean binary GLB
    chunks = []
    bvs = []
    accessors = []
    offset = 0

    def add_bv(raw_bytes, target=None):
        nonlocal offset
        raw_bytes = pad4(raw_bytes)
        bv = {"buffer": 0, "byteOffset": offset, "byteLength": len(raw_bytes)}
        if target is not None:
            bv["target"] = target
        bvs.append(bv)
        chunks.append(raw_bytes)
        offset += len(raw_bytes)
        return len(bvs) - 1

    # Indices (UINT32)
    idx_flat = idx.ravel().astype(np.uint32)
    bv_idx = add_bv(idx_flat.tobytes(), 34963)
    acc_idx = len(accessors)
    accessors.append({
        "bufferView": bv_idx, "componentType": 5125, "count": int(idx_flat.size), "type": "SCALAR"
    })

    # POSITION
    bv_pos = add_bv(pos.astype(np.float32).tobytes(), 34962)
    acc_pos = len(accessors)
    accessors.append({
        "bufferView": bv_pos, "componentType": 5126, "count": int(pos.shape[0]), "type": "VEC3",
        "min": [float(v) for v in pos.min(axis=0)],
        "max": [float(v) for v in pos.max(axis=0)],
    })

    # NORMAL
    bv_nrm = add_bv(nrm.astype(np.float32).tobytes(), 34962)
    acc_nrm = len(accessors)
    accessors.append({
        "bufferView": bv_nrm, "componentType": 5126, "count": int(nrm.shape[0]), "type": "VEC3"
    })

    # TEXCOORD_0
    bv_uv = add_bv(uv.astype(np.float32).tobytes(), 34962)
    acc_uv = len(accessors)
    accessors.append({
        "bufferView": bv_uv, "componentType": 5126, "count": int(uv.shape[0]), "type": "VEC2"
    })

    out_images = []
    out_textures = []
    out_mat = {
        "name": "MuralReliefMat",
        "pbrMetallicRoughness": {
            "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
            "metallicFactor": 0.0,
            "roughnessFactor": 0.88,
        },
        "alphaMode": "OPAQUE",
        "doubleSided": False,
    }
    for b, mime, slot in tex_entries:
        bv_im = add_bv(b)
        im_i = len(out_images)
        out_images.append({"bufferView": bv_im, "mimeType": mime})
        t_i = len(out_textures)
        out_textures.append({"source": im_i})
        if slot == "baseColor":
            out_mat["pbrMetallicRoughness"]["baseColorTexture"] = {"index": t_i}
        elif slot == "normal":
            out_mat["normalTexture"] = {"index": t_i, "scale": 0.75}
        elif slot == "mr":
            out_mat["pbrMetallicRoughness"]["metallicRoughnessTexture"] = {"index": t_i}
            out_mat["pbrMetallicRoughness"]["metallicFactor"] = 1.0
            out_mat["pbrMetallicRoughness"]["roughnessFactor"] = 1.0

    out_gltf = {
        "asset": {"version": "2.0", "generator": "citizenit-relief-pipeline"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "MuralRelief", "mesh": 0}],
        "meshes": [{
            "name": "MuralReliefMesh",
            "primitives": [{
                "attributes": {"POSITION": acc_pos, "NORMAL": acc_nrm, "TEXCOORD_0": acc_uv},
                "indices": acc_idx,
                "material": 0,
            }]
        }],
        "materials": [out_mat],
        "textures": out_textures,
        "images": out_images,
        "accessors": accessors,
        "bufferViews": bvs,
        "buffers": [{"byteLength": offset}],
    }

    json_bytes = pad4(json.dumps(out_gltf, separators=(",", ":")).encode("utf-8"), b" ")
    bin_bytes = b"".join(chunks)
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total_len))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_bytes), b"BIN\x00"))
        f.write(bin_bytes)

    size_mb = os.path.getsize(out_path) / (1024 * 1024)
    print(f"Prepared relief GLB: {out_path}")
    print(f"  verts={pos.shape[0]:,}  tris={idx.shape[0]:,}  size={size_mb:.2f} MB")
    print(f"  bbox min={[round(float(v), 4) for v in pos.min(axis=0)]}  max={[round(float(v), 4) for v in pos.max(axis=0)]}")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--rot-x", type=float, default=0.0)
    ap.add_argument("--rot-y", type=float, default=0.0)
    ap.add_argument("--z-clip-frac", type=float, default=0.45)
    ap.add_argument("--y-clip-min-frac", type=float, default=0.0)
    ap.add_argument("--scale-xy", type=float, default=1.0)
    ap.add_argument("--offset-x", type=float, default=0.0)
    ap.add_argument("--offset-y", type=float, default=0.0)
    ap.add_argument("--depth", type=float, default=0.09)
    ap.add_argument("--tex-size", type=int, default=1024)
    args = ap.parse_args()
    process_relief(
        args.input, args.output, args.rot_x, args.rot_y, args.z_clip_frac,
        args.y_clip_min_frac, args.scale_xy, args.offset_x, args.offset_y,
        args.depth, args.tex_size
    )
