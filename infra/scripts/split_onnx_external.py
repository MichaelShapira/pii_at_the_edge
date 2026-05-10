#!/usr/bin/env python3
"""
Split an ONNX model's external data into multiple chunks so the total
per-chunk size stays under Chrome's typed-array allocation limit
(~2 GB in most configurations).

Each tensor initializer's `location`, `offset`, and `length` fields are
rewritten to point to the chunk the tensor actually lives in.

Usage:
    python split_onnx_external.py \
        --onnx /tmp/model_fp16.onnx \
        --data /tmp/model_fp16.onnx.data \
        --num-chunks 2 \
        --outdir /tmp/split/
"""

import argparse
import os
import shutil

import onnx


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--onnx", required=True, help="Input ONNX file")
    ap.add_argument("--data", required=True, help="Input external .data file")
    ap.add_argument("--num-chunks", type=int, default=2)
    ap.add_argument("--outdir", required=True)
    ap.add_argument(
        "--base-data-name",
        default="model_fp16.onnx_data",
        help="Base external-data filename that Transformers.js expects. "
        "Chunks become <base> (index 0), <base>_1, <base>_2, ...",
    )
    args = ap.parse_args()

    os.makedirs(args.outdir, exist_ok=True)

    # Collect tensor metadata in on-disk order.
    m = onnx.load(args.onnx, load_external_data=False)
    tensors = []
    for init in m.graph.initializer:
        loc = None
        off = 0
        length = 0
        for ed in init.external_data:
            if ed.key == "location":
                loc = ed.value
            elif ed.key == "offset":
                off = int(ed.value)
            elif ed.key == "length":
                length = int(ed.value)
        if loc is None:
            continue  # inline tensor; ignored
        tensors.append({"init": init, "loc": loc, "off": off, "length": length})

    if not tensors:
        raise SystemExit("No external-data tensors found; nothing to split.")

    # Sort by current byte offset so we walk the file in order.
    tensors.sort(key=lambda t: t["off"])

    total_size = os.path.getsize(args.data)
    target = total_size // args.num_chunks

    # Assign each tensor to a chunk index. Bump chunk index when cumulative
    # bytes cross the target boundary, but never mid-tensor.
    cumulative = 0
    boundaries = [0]  # byte offset where each new chunk begins
    current_chunk = 0
    for t in tensors:
        if (
            current_chunk < args.num_chunks - 1
            and cumulative + t["length"] > target * (current_chunk + 1)
            and cumulative >= target * (current_chunk + 1) - target // 2
        ):
            # Round up to the next chunk at this tensor boundary.
            current_chunk += 1
            boundaries.append(t["off"])
        t["chunk_index"] = current_chunk
        cumulative = t["off"] + t["length"]

    # If we didn't fill every chunk, add synthetic boundaries to
    # represent empty-trailing chunks as starting at total_size.
    while len(boundaries) < args.num_chunks:
        boundaries.append(total_size)

    # Compute per-chunk byte ranges [start, end).
    chunk_ranges = []
    for i in range(args.num_chunks):
        start = boundaries[i]
        end = boundaries[i + 1] if i + 1 < args.num_chunks else total_size
        chunk_ranges.append((start, end))

    print(f"Total size: {total_size} bytes")
    for i, (s, e) in enumerate(chunk_ranges):
        size_mb = (e - s) / (1024 * 1024)
        print(f"  chunk {i}: [{s}, {e})  = {size_mb:.1f} MiB")

    # Rewrite each tensor's external_data to point at its chunk + relative offset.
    for t in tensors:
        idx = t["chunk_index"]
        chunk_start, _ = chunk_ranges[idx]
        new_off = t["off"] - chunk_start
        chunk_name = (
            args.base_data_name if idx == 0 else f"{args.base_data_name}_{idx}"
        )

        # Update external_data entries in place.
        for ed in t["init"].external_data:
            if ed.key == "location":
                ed.value = chunk_name
            elif ed.key == "offset":
                ed.value = str(new_off)

    # Save the rewritten ONNX graph.
    out_onnx = os.path.join(args.outdir, os.path.basename(args.onnx))
    onnx.save(m, out_onnx)
    print(f"Wrote patched graph: {out_onnx}")

    # Slice the data file into chunks.
    with open(args.data, "rb") as src:
        for i, (start, end) in enumerate(chunk_ranges):
            chunk_name = (
                args.base_data_name if i == 0 else f"{args.base_data_name}_{i}"
            )
            out_path = os.path.join(args.outdir, chunk_name)
            src.seek(start)
            remaining = end - start
            with open(out_path, "wb") as dst:
                while remaining > 0:
                    buf = src.read(min(remaining, 16 * 1024 * 1024))
                    if not buf:
                        break
                    dst.write(buf)
                    remaining -= len(buf)
            print(f"Wrote chunk {i}: {out_path} ({end - start} bytes)")


if __name__ == "__main__":
    main()
