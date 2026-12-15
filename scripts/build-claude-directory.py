#!/usr/bin/env python3
"""Build the Claude plugin directory edition of this repository's plugin bundle.

The bundle (the folder every agent platform installs from) stays the single source of the
skills. The Claude plugin directory checks a plugin's text by word and reads its listing
icon and links from the plugin folder, so its edition is generated into a folder of its own:
the bundle's files, the rewording that directory needs, the listing links and the icon.

  python3 <this script>            write the edition
  python3 <this script> --check    fail if the committed edition differs from a fresh build

Configuration: directory/claude/config.json (paths are relative to the repository root).
"""
import json
import pathlib
import shutil
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
CONFIG = ROOT / 'directory' / 'claude' / 'config.json'


def build(out):
    cfg = json.loads(CONFIG.read_text(encoding='utf-8'))
    bundle = ROOT / cfg['bundle']
    skip = set(cfg.get('exclude', []))
    rewords = {}
    if cfg.get('rewords'):
        rewords = json.loads((ROOT / cfg['rewords']).read_text(encoding='utf-8'))
    used = set()
    for src in sorted(p for p in bundle.rglob('*') if p.is_file()):
        rel = src.relative_to(bundle).as_posix()
        if any(rel == s or rel.startswith(s + '/') for s in skip):
            continue
        dst = out / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        if rel in rewords:
            text = src.read_bytes().decode('utf-8').replace('\r\n', '\n')  # a Windows checkout may hold CRLF
            for old, new in rewords[rel]:
                if text.count(old) != 1:
                    sys.exit(f'{rel}: expected this text exactly once, found {text.count(old)}: {old[:90]!r}\n'
                             f'The bundle changed: update {cfg["rewords"]}.')
                text = text.replace(old, new)
            dst.write_bytes(text.encode('utf-8'))
            used.add(rel)
        else:
            shutil.copyfile(src, dst)
    missing = set(rewords) - used
    if missing:
        sys.exit(f'{cfg["rewords"]} names files that are not in the bundle: {sorted(missing)}')
    manifest = out / '.claude-plugin' / 'plugin.json'
    data = json.loads(manifest.read_text(encoding='utf-8'))
    data.update(cfg.get('manifest', {}))
    manifest.write_bytes((json.dumps(data, indent=2, ensure_ascii=False) + '\n').encode('utf-8'))
    if cfg.get('icon'):
        shutil.copyfile(ROOT / cfg['icon'], out / '.claude-plugin' / 'icon.png')
    return cfg


def same(a, b):
    left = sorted(p.relative_to(a).as_posix() for p in a.rglob('*') if p.is_file())
    right = sorted(p.relative_to(b).as_posix() for p in b.rglob('*') if p.is_file())
    if left != right:
        return f'file lists differ: {sorted(set(left) ^ set(right))}'
    for rel in left:
        one, two = (a / rel).read_bytes(), (b / rel).read_bytes()
        if not rel.endswith('.png'):               # ignore the line endings of a checkout
            one, two = one.replace(b'\r\n', b'\n'), two.replace(b'\r\n', b'\n')
        if one != two:
            return f'{rel} differs'
    return ''


def main():
    cfg = json.loads(CONFIG.read_text(encoding='utf-8'))
    target = ROOT / cfg['out']
    if '--check' in sys.argv[1:]:
        with tempfile.TemporaryDirectory() as tmp:
            fresh = pathlib.Path(tmp) / 'edition'
            build(fresh)
            if not target.is_dir():
                sys.exit(f'{cfg["out"]} is missing: run this script without --check')
            diff = same(fresh, target)
            if diff:
                sys.exit(f'{cfg["out"]} is stale ({diff}): run this script without --check')
        print(f'{cfg["out"]} matches a fresh build')
        return
    if target.exists():
        shutil.rmtree(target)
    build(target)
    print(f'wrote {cfg["out"]}')


if __name__ == '__main__':
    main()
