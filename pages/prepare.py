#!/usr/bin/env python3
"""Prepare the GitHub Pages site. The Toy/offline package remains fully self-contained.

Pages publishes the existing game assets at their same-origin paths so a player only
downloads what is needed. Frequent original sound effects remain inline to avoid
startup/first-step audio latency. All other audio and built-in mod textures are lazy.
"""
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "pages-dist"
RELEASE_MARKER = "/* MC_PAGES_RELEASE */ null"
COMMON_SOUNDS = re.compile(
    r"^(block\.(stone|grass|wood|gravel|sand|dirt|deepslate)\.(step|break|place|hit)"
    r"|entity\.player\.(hurt|attack\.\w+)|entity\.generic\.eat|ui\.button\.click|entity\.item\.pickup)$"
)
DECODER = json.JSONDecoder()


def asset_path(out, name):
    # Names originate in the bundled data, but never allow an asset to escape Pages output.
    if not re.fullmatch(r"[A-Za-z0-9_./-]+", name):
        raise ValueError("invalid asset path: " + name)
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts or "." in path.parts:
        raise ValueError("unsafe asset path: " + name)
    p = out.joinpath(*path.parts)
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def one_match(pattern, text, label):
    matches = list(re.finditer(pattern, text))
    if len(matches) != 1:
        raise ValueError(f"{label}: expected one block, got {len(matches)}")
    return matches[0]


def externalize_web_assets(raw, out):
    text = gzip.decompress(raw).decode("utf-8")
    # The imported preview HTML has a generic 1280px body-scaling shim intended for
    # third-party artifact previews. It fights MC's own Stage on narrow landscape
    # windows (the stage was scaled twice). Remove it ONLY from the public Pages output.
    preview = [m for m in re.finditer(r"<script\b[^>]*>(.*?)</script\s*>", text[:200000], re.S | re.I)
               if "var W = 1280, MINH = 800, NARROW = 1024" in m.group(1)
               and "data-h5-preview-fit" in m.group(1)]
    if len(preview) != 1:
        raise ValueError("unexpected generic preview-fit shim count")
    text = text[:preview[0].start()] + text[preview[0].end():]
    print("Pages viewport: removed generic preview scaling (MC Stage remains authoritative)")
    # Keep the exact event table made by build_payload.py. Existing audio.js: Sound.decode
    # reads the prewarmed subset inline and fetches all other existing AAC files as needed.
    ev_match = one_match(r"window\.SOUND_EVENTS\s*=\s*\{", text, "sound events")
    events, event_end = DECODER.raw_decode(text, ev_match.end() - 1)
    files_match = re.match(
        r";\s*window\.SOUNDS\s*=\s*\{\s*events:\s*window\.SOUND_EVENTS,\s*files:\s*", text[event_end:]
    )
    if files_match is None:
        raise ValueError("unexpected inlined sound pack format")
    files_start = event_end + files_match.end()
    files, files_end = DECODER.raw_decode(text, files_start)
    if not isinstance(events, dict) or not isinstance(files, dict) or not files:
        raise ValueError("invalid sound pack")
    refs = {item["name"] for group in events.values() for item in group}
    if refs != set(files):
        raise ValueError("sound event references do not match bundled sound files")
    common = {item["name"] for event, group in events.items() if COMMON_SOUNDS.fullmatch(event) for item in group}
    if not common:
        raise ValueError("no common sounds found")
    audio_bytes = 0
    for name, data in files.items():
        decoded = base64.b64decode(data, validate=True)
        asset_path(out, "sounds/sfx/" + name + ".m4a").write_bytes(decoded)
        audio_bytes += len(decoded)
    small = {name: files[name] for name in sorted(common)}
    text = text[:files_start] + json.dumps(small, separators=(",", ":")) + ", external: true" + text[files_end:]
    print(f"Pages 音效：{len(common)} 常用内联，{len(files)-len(common)} 按需；外部资源 {audio_bytes / 1048576:.2f} MiB")

    # Only this known data-URL map is externalized, not the mod scripts or user-created
    # textures. Its existing image/audio shims can resolve a normal same-origin URL.
    mm = one_match(r"window\.__MODFILES\s*=\s*\{", text, "mod assets")
    mods, mods_end = DECODER.raw_decode(text, mm.end() - 1)
    mapped = {}
    mod_bytes = 0
    types = {".png": "data:image/png;base64,", ".ogg": "data:audio/ogg;base64,", ".m4a": "data:audio/mp4;base64,"}
    for name, data in mods.items():
        ext = PurePosixPath(name).suffix
        prefix = types.get(ext)
        if not name.startswith("mods/") or prefix is None or not isinstance(data, str) or not data.startswith(prefix):
            raise ValueError("unexpected bundled mod asset: " + name)
        decoded = base64.b64decode(data[len(prefix):], validate=True)
        asset_path(out, name).write_bytes(decoded)
        mapped[name] = name
        mod_bytes += len(decoded)
    if not mapped:
        raise ValueError("no bundled mod assets to externalize")
    text = text[:mm.end() - 1] + json.dumps(mapped, separators=(",", ":")) + text[mods_end:]
    print(f"Pages 模组：{len(mapped)} 个静态资源，{mod_bytes / 1048576:.2f} MiB；无模组无需加载")
    return gzip.compress(text.encode("utf-8"), compresslevel=9, mtime=0)


def prepare_pages(pkg, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(pkg) as z:
        idx = z.read("index.html").decode("utf-8")
        full = z.read("payload.bin")
        core = externalize_web_assets(full, out)
        sha = hashlib.sha256(core).hexdigest()
        release = {"schema": 1, "sha256": sha, "bytes": len(core), "url": "payload.bin?v=" + sha[:32]}
        if idx.count(RELEASE_MARKER) != 1:
            raise ValueError("Pages release marker missing or duplicated")
        idx = idx.replace(RELEASE_MARKER, json.dumps(release, separators=(",", ":")), 1)
        (out / "index.html").write_text(idx, encoding="utf-8")
        # Keep this familiar path for older loaders and the no-manifest fallback as well.
        (out / "payload.bin").write_bytes(core)
        (out / "payload-release.json").write_text(json.dumps(release, separators=(",", ":")), encoding="utf-8")
        for name in z.namelist():
            if name.startswith("js/") and not name.endswith("/"):
                asset_path(out, name).write_bytes(z.read(name))
    print(f"首包 {len(full) / 1048576:.2f} -> {len(core) / 1048576:.2f} MiB ({100*(1-len(core)/len(full)):.1f}% smaller)")
    print(f"Pages release {sha}; output {out}")


def main():
    pkg = ROOT / "payload_pkg.zip"
    if not pkg.is_file():
        import subprocess
        for cmd in ([sys.executable, str(ROOT / "build_payload.py")],
                    [sys.executable, str(ROOT / "pack_for_toy.py")]):
            print("+", " ".join(cmd))
            subprocess.run(cmd, cwd=ROOT, check=True)
    if not pkg.is_file():
        sys.exit("构建失败：没有生成 payload_pkg.zip")
    if OUT.is_dir():
        shutil.rmtree(OUT)
    prepare_pages(pkg, OUT)


if __name__ == "__main__":
    main()
