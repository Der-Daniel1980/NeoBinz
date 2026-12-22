#!/usr/bin/env python3
"""Sammelt die Lizenzen aller in neobinz einkompilierten Bibliotheken.

Schreibt rust/licenses/bibliotheken.txt (vollständige Texte, kommt in alle Rust-Pakete),
rust/licenses/rust-standardbibliothek.html und die Tabelle in THIRD-PARTY-LICENSES.md.
Nach jeder Änderung an rust/Cargo.lock neu ausführen (Linux/WSL): python3 rust/tools/licenses.py
"""
import glob
import json
import os
import re
import shutil
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, 'rust', 'licenses')
CARGO = ['bash', os.path.join(ROOT, 'rust', 'tools', 'cargo.sh'), 'licenses']
TARGETS = ['x86_64-pc-windows-gnu', 'x86_64-unknown-linux-gnu']
NAME = re.compile(r'^(licen[sc]e|copying|copyright|notice|unlicense)', re.I)


def cargo(*args):
    return subprocess.run(CARGO + list(args), check=True, stdout=subprocess.PIPE, encoding='utf-8').stdout


def read(path):
    with open(path, encoding='utf-8', errors='replace') as f:
        text = f.read().replace('\r\n', '\n').replace('\f', '\n')
    return '\n'.join(line.rstrip() for line in text.split('\n')).strip('\n')


def license_files(crate_dir, expression):
    found = []
    for base, _, files in os.walk(crate_dir):
        found += [os.path.join(base, f) for f in files if NAME.match(f) and not f.endswith('.rs')]
    found.sort(key=lambda p: (p.count(os.sep), p))
    # Freie Wahl und MIT dabei: der MIT-Text genügt. Texte fremder Teile in Unterordnern bleiben immer dabei.
    top = [p for p in found if os.path.dirname(p) == crate_dir]
    mit = [p for p in top if re.search(r'mit', os.path.basename(p), re.I)]
    if mit and ' AND ' not in expression and 'MIT' in expression:
        found = mit + [p for p in found if p not in top]
    return found


def main():
    used = set()
    for target in TARGETS:
        for line in cargo('tree', '--locked', '-p', 'neobinz', '-e', 'normal', '--target', target, '--prefix', 'none', '-f', '{p}').splitlines():
            m = re.match(r'^(\S+) v(\S+)', line)
            if m:
                used.add((m.group(1), m.group(2)))
    crates = [p for p in json.loads(cargo('metadata', '--locked', '--format-version', '1'))['packages']
              if (p['name'], p['version']) in used and p['source']]
    crates.sort(key=lambda p: (p['name'], p['version']))

    texts = {}  # Text -> [Überschriften]
    rows = {}
    for p in crates:
        expr = re.sub(r'\s*/\s*', ' OR ', p['license'] or '')
        if not expr or not p['repository']:
            sys.exit(f"{p['name']} {p['version']}: Lizenz oder Projektadresse fehlt")
        crate_dir = os.path.dirname(p['manifest_path'])
        files = license_files(crate_dir, expr)
        base = re.sub(r'_macros$', '', p['name'])
        extra = os.path.join(OUT, 'extra', base + '.txt')
        if not files and os.path.isfile(extra):
            files = [extra]
        if not files:
            sys.exit(f"{p['name']} {p['version']}: kein Lizenztext – aus {p['repository']} nach rust/licenses/extra/{base}.txt übernehmen")
        for f in files:
            texts.setdefault(read(f), []).append(f"{p['name']} {p['version']} ({expr})")
        rows[p['name']] = f"| [{p['name']}]({re.sub(r'(\.git|/)$', '', p['repository'])}) | {expr} |"

    # Laufzeitteile, die der Linker (zig) einbindet
    zig = os.path.dirname(os.path.realpath(shutil.which('zig', path=os.path.expanduser('~/.local/bin') + ':' + os.environ['PATH'])))
    for title, rel in (('mingw-w64-Laufzeit (nur Windows)', 'lib/libc/mingw/COPYING'), ('LLVM libunwind und compiler-rt', 'lib/libunwind/LICENSE.TXT')):
        texts.setdefault(read(os.path.join(zig, rel)), []).append(title)

    line = '=' * 80
    parts = ['In neobinz (Rust-Ausgabe) einkompilierte Bibliotheken und ihre Lizenztexte.\n'
             'Erzeugt mit rust/tools/licenses.py – nicht von Hand ändern.\n'
             'Rust-Standardbibliothek: siehe rust-standardbibliothek.html']
    for text, users in texts.items():
        parts.append(line + '\n' + '\n'.join(dict.fromkeys(users)) + '\n' + line + '\n\n' + text)
    with open(os.path.join(OUT, 'bibliotheken.txt'), 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n\n'.join(parts) + '\n')

    env = dict(os.environ, PATH=os.path.expanduser('~/.cargo/bin') + ':' + os.environ['PATH'])
    sysroot = subprocess.run(['rustc', '--print', 'sysroot'], check=True, stdout=subprocess.PIPE, encoding='utf-8', env=env,
                             cwd=os.path.join(ROOT, 'rust')).stdout.strip()
    std = glob.glob(os.path.join(sysroot, 'share', 'doc', 'rust', 'COPYRIGHT-library.html'))
    if not std:
        sys.exit('COPYRIGHT-library.html fehlt in der Rust-Werkzeugkette')
    with open(os.path.join(OUT, 'rust-standardbibliothek.html'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(read(std[0]) + '\n')

    third = os.path.join(ROOT, 'THIRD-PARTY-LICENSES.md')
    old = read(third)
    table = '<!-- crates:anfang -->\n| Crate | Lizenz |\n|---|---|\n' + '\n'.join(rows[n] for n in sorted(rows)) + '\n<!-- crates:ende -->'
    new, n = re.subn(r'<!-- crates:anfang -->.*<!-- crates:ende -->', lambda _: table, old, flags=re.S)
    if n != 1:
        sys.exit('THIRD-PARTY-LICENSES.md: Marken crates:anfang/crates:ende fehlen')
    with open(third, 'w', encoding='utf-8', newline='\n') as f:
        f.write(new + '\n')
    print(f'{len(crates)} Crates, {len(texts)} verschiedene Lizenztexte')


main()
