"""Generate a deployable static site or a Windows portable package from local files."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parent.parent
RELEASE = ROOT / 'release'


def web():
    subprocess.run([sys.executable, str(ROOT / 'build_single.py')], check=True)
    target = RELEASE / 'web'
    target.mkdir(parents=True, exist_ok=True)
    shutil.copytree(ROOT / 'web', target, dirs_exist_ok=True)
    shutil.copyfile(ROOT / '分页工具-网页版.html', target / 'PDFPageTools-offline.html')
    # Shipping manifests must contain only real download links, never guessed URLs.
    links = ROOT / 'release-links.json'
    if links.exists():
        data = json.loads(links.read_text(encoding='utf-8'))
        for item in data.get('downloads', []):
            if not item['url'].startswith('https://'):
                raise ValueError('Desktop download URLs must use HTTPS')
    else:
        data = {'downloads': []}
    (target / 'release-links.json').write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    # 内容变化即生成新缓存版本，升级时保留当前已打开的工作会话。
    shell = [p.relative_to(target).as_posix() for p in sorted(target.rglob('*'))
             if p.is_file() and p.name not in ('sw.js', 'PDFPageTools-offline.html')]
    digest = hashlib.sha256()
    for name in shell:
        digest.update(name.encode('utf-8'))
        digest.update((target / name).read_bytes())
    worker = (ROOT / 'web/sw.js').read_text(encoding='utf-8')
    worker = worker.replace('__BUILD_HASH__', digest.hexdigest()[:16]).replace('/* __SHELL__ */', json.dumps(shell))
    (target / 'sw.js').write_text(worker, encoding='utf-8')
    archive = RELEASE / 'PDFPageTools-web.zip'
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
        for p in sorted(target.rglob('*')):
            if p.is_file():
                z.write(p, p.relative_to(target))
    print('WEB_RELEASE ' + str(archive))
    return target


def windows_portable():
    runtime = ROOT / 'desktop/runtime'
    if not (runtime / 'electron.exe').exists():
        raise SystemExit('Missing desktop/runtime/electron.exe')
    version = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']
    archive = RELEASE / f'PDFPageTools-{version}-win-x64-portable.zip'
    prefix = 'PDFPageTools/'
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
        for p in sorted(runtime.rglob('*')):
            if p.is_file():
                rel = p.relative_to(runtime).as_posix()
                if rel == 'resources/default_app.asar':
                    continue
                if rel == 'electron.exe':
                    rel = 'PDFPageTools.exe'
                z.write(p, prefix + rel)
        z.write(ROOT / 'package.json', prefix + 'resources/app/package.json')
        for p in sorted((ROOT / 'desktop').glob('*.cjs')):
            z.write(p, prefix + 'resources/app/desktop/' + p.name)
        for p in sorted((ROOT / 'web').rglob('*')):
            if p.is_file():
                z.write(p, prefix + 'resources/app/web/' + p.relative_to(ROOT / 'web').as_posix())
        for p in sorted((ROOT / 'desktop').glob('*.ps1')):
            z.write(p, prefix + 'resources/native/' + p.name)
        # Optional bundled light-ocr runtime (scripts/setup-light-ocr-vendor.ps1).
        vendor = ROOT / 'desktop/vendor/light-ocr'
        if (vendor / 'node.exe').exists():
            for p in sorted(vendor.rglob('*')):
                if p.is_file():
                    rel = p.relative_to(vendor).as_posix()
                    z.write(p, prefix + 'resources/light-ocr/' + rel)
        z.writestr(prefix + 'README.txt', 'Extract the entire ZIP, then run PDFPageTools.exe.\r\nFiles are processed locally. Word pagination and OCR require Windows.\r\n')
    with archive.open('rb') as f:
        digest = hashlib.file_digest(f, 'sha256').hexdigest()
    archive.with_suffix('.zip.sha256').write_text(digest + '  ' + archive.name + '\n', encoding='ascii')
    print('WINDOWS_RELEASE ' + str(archive))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=['web', 'windows-portable'])
    args = parser.parse_args()
    RELEASE.mkdir(exist_ok=True)
    if args.target == 'web':
        web()
    else:
        windows_portable()
