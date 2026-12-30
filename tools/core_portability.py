"""Offline final Core image gate; no filenames or matching paths from image data in diagnostics."""
from pathlib import Path
import argparse
import re

HOSTS = ('darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64')
ROOTS = ('/users/', '/volumes/', '/home/', '/root/', '/private/var/', '/var/folders/',
         '/private/tmp/', '/tmp/', '/.cargo/', '/.rustup/', '/opt/homebrew/', '/usr/local/src/',
         '/appdata/', '/documents/', '/target/release/', '/rustc/checkout/')
DRIVE = re.compile(rb'[a-z]:/[a-z0-9_. -]{1,110}/')
TAG = re.compile(rb'GLIBC_(\d+\.\d+(?:\.\d+)?)\0')


def check(host, data):
    """Check for known build roots and ABI markers without printing image contents."""
    errors = []
    magic = {'darwin': b'\xcf\xfa\xed\xfe', 'linux': b'\x7fELF', 'win32': b'MZ'}
    if not data.startswith(magic[host.split('-')[0]]):
        errors.append('format')
    raw = data.lower().replace(b'\\', b'/')
    # Rust embeds the runtime IPC temporary name on Unix, not a build path.
    for encoding, text in [('latin1', raw), ('utf-16le', raw)]:
        text = text.replace('/tmp/orbi-'.encode(encoding), b'')
        if any(root.encode(encoding) in text for root in ROOTS):
            errors.append(encoding + ':path')
        if encoding == 'latin1':
            drive = DRIVE.search(text)
        else:
            drive = re.search(rb'[a-z]\0:\0/\0(?:[a-z0-9_. -]\0){1,110}/\0', text)
        if drive:
            errors.append(encoding + ':drive')
    if host.startswith('win'):
        pdb = re.findall(rb'RSDS.{20}([^\0]{1,512})\0', data, re.S)
        if any(name not in (b'orbi_core.pdb', b'orbi-core.pdb', b'orbi.pdb') for name in pdb) or raw.count(b'.pdb') != len(pdb):
            errors.append('PDB path')
    if host.startswith('linux'):
        versions = {tuple(map(int, s.split(b'.'))) for s in TAG.findall(data)}
        if not data.startswith(b'\x7fELF') or not versions or max(versions) > (2, 31) or b'GLIBC_PRIVATE' in data:
            errors.append('glibc baseline')
        if versions:
            print(host, 'highest version tag:', '.'.join(map(str, max(versions))))
    return errors


def main(root):
    names = {h: 'orbi-core-' + h + ('.exe' if h.startswith('win') else '') for h in HOSTS}
    if root.is_symlink() or set(p.name for p in root.iterdir()) != set(names.values()):
        raise SystemExit('expected exactly five images')
    failed = 0
    for host, name in names.items():
        file = root / name
        if file.is_symlink() or not file.is_file() or not (1024 < file.stat().st_size <= 128 << 20):
            raise SystemExit('invalid file: ' + host)
        errors = check(host, file.read_bytes())
        print(host, 'FAIL ' + ', '.join(errors) if errors else 'PASS')
        failed += bool(errors)
    return int(failed > 0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('artifacts', type=Path)
    raise SystemExit(main(parser.parse_args().artifacts))
