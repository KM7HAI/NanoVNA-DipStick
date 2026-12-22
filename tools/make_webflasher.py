#!/usr/bin/env python3
"""Collect DipStick release files for the browser flasher.

    make_webflasher.py --out webflasher/firmware
    make_webflasher.py --out DIR --include-test
    make_webflasher.py --out DIR --file H4:standard=NanoVNA-H4_DipStick-DT-2.01.dfu
    make_webflasher.py --out DIR --verify
    make_webflasher.py --self-test

The normal run asks GitHub for the newest release of each build (and, with
--include-test, the newest test build too), downloads the exact release
files into DIR, checks them, and writes DIR/manifest.json with their sizes
and SHA-256s. It is the same list the release page gives, kept on the same
site as the flasher so the browser can fetch it without CORS problems.

--file adds files from this computer instead of GitHub, for development.
--verify checks an existing DIR/manifest.json without using the network.
--self-test runs a small offline test.

Part of DipStick. GPL-3.0-or-later; see LICENSE.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import dfuse_pack

DEFAULT_REPO = 'HamRadioDude/NanoVNA-DipStick'
DEFAULT_OUT = os.path.join('webflasher', 'firmware')
FLASH_START = 0x08000000
PARTB_START = 0x08028000
PARTB_MAGIC = 0x42325444
STOCK_SLOT0 = 0x08023800
STOCK_SLOT1 = 0x08028000
MODELS = ('H4', 'H', 'FV2', 'FV3')
MODEL_ORDER = {'H4': 0, 'H': 1, 'FV2': 2, 'FV3': 3}
VARIANTS = {
    'H4': ('standard',),
    'H': ('standard', 'smith'),
    'FV2': ('RevD', 'RevC'),
    'FV3': ('standard',)
}
USER_AGENT = 'dipstick-webflasher/1'

ASSET_RULES = [
    ('H4', re.compile(r'^NanoVNA-H4_DipStick-(?P<version>.+)\.dfu$')),
    ('H', re.compile(r'^NanoVNA-H_DipStick-Lite-(?P<version>.+?)(?P<smith>-smith)?\.bin$')),
    ('FV2', re.compile(r'^NanoVNA-FV2-RevC_DipStick-(?P<version>.+)\.bin$')),
    ('FV2', re.compile(r'^NanoVNA-FV2_DipStick-(?P<version>.+)\.bin$')),
    ('FV3', re.compile(r'^NanoVNA-FV3_DipStick-(?P<version>.+)\.bin$')),
]


def fail(message):
    raise SystemExit('make_webflasher: ' + message)


def slug(text):
    return re.sub(r'[^a-z0-9]+', '-', text.lower()).strip('-')


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def api_headers(token):
    headers = {
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': USER_AGENT
    }
    if token:
        headers['Authorization'] = 'Bearer ' + token
    return headers


def download_url(url, dest, token, timeout=120):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part = dest + '.part'
    digest = hashlib.sha256()
    try:
        request = urllib.request.Request(url, headers={'User-Agent': USER_AGENT})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                fail('GET %s returned HTTP %s' % (url, response.status))
            with open(part, 'wb') as f:
                for chunk in iter(lambda: response.read(65536), b''):
                    f.write(chunk)
                    digest.update(chunk)
        os.replace(part, dest)
    finally:
        if os.path.exists(part):
            os.remove(part)
    return digest.hexdigest(), os.path.getsize(dest)


def classify(name):
    """Which model, variant and version a release asset name is for."""
    for model, pattern in ASSET_RULES:
        match = pattern.match(name)
        if not match:
            continue
        version = match.group('version')
        if model == 'H':
            variant = 'smith' if (match.group('smith') or '-smith' in name) else 'standard'
            if version.endswith('-smith'):
                version = version[:-len('-smith')]
            label = 'Lite ' + version
        elif model == 'FV2':
            variant = 'RevC' if 'RevC' in name else 'RevD'
            label = version
        else:
            variant = 'standard'
            label = version
        return {
            'model': model,
            'variant': variant,
            'version': version,
            'label': label,
            'format': 'dfuse' if model == 'H4' else 'bin'
        }
    return None


def channel_for(release, version, asset_name=''):
    """release, test, or special (a one-off debug or issue file)."""
    tag = str(release.get('tag_name', ''))
    name = str(release.get('name') or '').lower()
    text = (tag + ' ' + str(version) + ' ' + str(asset_name) + ' ' + name).lower()
    # One-off builds for a single fault report are not for the general page.
    if ('debug build' in name or 'debug' in tag.lower() or
            ('test file' in name and 'for issue' in name)):
        return 'special'
    if ('untested' in name or 'not yet run' in name or
            re.search(r'(?:^|[-_ ])test\d*(?:$|[-_ .])', text)):
        return 'test'
    return 'release'


def release_time(release):
    return release.get('published_at') or release.get('created_at') or ''


def release_url(repo, tag):
    if not tag or tag == 'local':
        return ''
    return 'https://github.com/%s/releases/tag/%s' % (repo, urllib.parse.quote(tag, safe=''))


def fetch_json(url, token, timeout):
    request = urllib.request.Request(url, headers=api_headers(token))
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        fail('GitHub returned HTTP %s for %s (rate limit? use --token or GITHUB_TOKEN)' % (error.code, url))
    except urllib.error.URLError as error:
        fail('could not reach %s: %s' % (url, error.reason))
    except ValueError as error:
        fail('GitHub sent something that is not JSON for %s: %s' % (url, error))


def fetch_releases(repo, token, tags, max_pages, timeout):
    base = 'https://api.github.com/repos/%s' % repo
    releases = []
    if tags:
        for tag in tags:
            releases.append(fetch_json(base + '/releases/tags/' + urllib.parse.quote(tag, safe=''), token, timeout))
        return releases
    for page in range(1, max_pages + 1):
        batch = fetch_json(base + '/releases?per_page=100&page=%d' % page, token, timeout)
        if not isinstance(batch, list):
            fail('GitHub sent an unexpected release list')
        releases.extend(batch)
        if len(batch) < 100:
            break
    return releases


def collect_candidates(releases, include_test, explicit_tags):
    """The newest build for each (model, variant, channel)."""
    chosen = {}
    for release in releases:
        if release.get('draft'):
            continue
        tag = release.get('tag_name', '')
        for asset in release.get('assets', []):
            info = classify(asset.get('name', ''))
            if not info:
                continue
            channel = channel_for(release, info['version'], asset.get('name', ''))
            if channel == 'special':
                continue
            if not explicit_tags and channel == 'test' and not include_test:
                continue
            key = (info['model'], info['variant'], channel)
            candidate = {
                'release': release,
                'asset': asset,
                'info': info,
                'channel': channel,
                'published': release_time(release),
                'tag': tag
            }
            old = chosen.get(key)
            if old is None or candidate['published'] > old['published']:
                chosen[key] = candidate
    return chosen


def make_id(info, tag):
    return slug('%s-%s-%s-%s' % (info['model'], info['variant'], info['version'], tag))


def unique_ids(builds):
    seen = {}
    for entry in builds:
        base = entry['id']
        count = seen.get(base, 0) + 1
        seen[base] = count
        if count > 1:
            entry['id'] = base + '-' + str(count)


def parse_file_spec(spec, default_version):
    if '=' not in spec:
        fail('--file needs MODEL[:VARIANT]=PATH, for example H4:standard=build/H4.dfu')
    left, path = spec.split('=', 1)
    bits = left.split(':', 1)
    model = bits[0]
    variant = bits[1] if len(bits) > 1 else None
    if model not in MODELS:
        fail('%s is not one of %s' % (model, ', '.join(MODELS)))
    path = os.path.abspath(path)
    if not os.path.isfile(path):
        fail('no such file: %s' % path)
    name = os.path.basename(path)
    info = classify(name)
    if info and info['model'] != model:
        fail('%s is a %s file, but the --file entry says %s' % (name, info['model'], model))
    if variant is None:
        if info:
            variant = info['variant']
        elif model == 'H':
            variant = 'smith' if '-smith' in name else 'standard'
        elif model == 'FV2':
            variant = 'RevC' if 'RevC' in name else 'RevD'
        else:
            variant = 'standard'
    if variant not in VARIANTS[model]:
        fail('%s is not a variant of %s (%s)' % (variant, model, ', '.join(VARIANTS[model])))
    if info and variant != info['variant']:
        fail('%s looks like the %s variant, but the --file entry says %s' % (name, info['variant'], variant))
    if model == 'H4' and not name.lower().endswith('.dfu'):
        fail('%s: an H4 file must be a .dfu' % name)
    if model != 'H4' and not name.lower().endswith('.bin'):
        fail('%s: a %s file must be a .bin' % (name, model))

    version = info['version'] if info else None
    if not version:
        for pattern in (
            r'NanoVNA-H4_DipStick-(.+?)\.dfu$',
            r'NanoVNA-H_DipStick-Lite-(.+?)\.bin$',
            r'NanoVNA-FV2(?:-RevC)?_DipStick-(.+?)\.bin$',
            r'NanoVNA-FV3_DipStick-(.+?)\.bin$'
        ):
            match = re.search(pattern, name, re.I)
            if match:
                version = match.group(1)
                break
    if not version:
        version = default_version or 'local'
    if model == 'H' and version.endswith('-smith'):
        version = version[:-len('-smith')]
    label = ('Lite ' + version) if model == 'H' else version
    return {
        'model': model,
        'variant': variant,
        'version': version,
        'label': label,
        'format': 'dfuse' if model == 'H4' else 'bin'
    }


def vector_problems(data, base, label):
    if len(data) < 8:
        return ['%s is too short to be firmware' % label]
    stack, reset = struct.unpack_from('<II', data, 0)
    if not 0x20000000 <= stack <= 0x20040000:
        return ['%s has a start-up stack pointer of 0x%08X, which is not in RAM' % (label, stack)]
    if not reset & 1:
        return ['%s does not start in Thumb mode' % label]
    if not base <= (reset & ~1) < base + len(data):
        return ['%s starts outside its own image (0x%08X)' % (label, reset & ~1)]
    return []


def check_file(path, model, fmt):
    """Check a downloaded file enough to catch a mixed-up release asset."""
    if not os.path.isfile(path):
        return ['the file is missing']
    size = os.path.getsize(path)
    if size <= 0:
        return ['the file is empty']
    problems = []
    if model == 'H4':
        if fmt != 'dfuse' or not path.lower().endswith('.dfu'):
            return ['an H4 file must be a .dfu']
        try:
            elements = dfuse_pack.read(path)
        except SystemExit as error:
            return ['the .dfu check failed: %s' % (error.code or 'unknown')]
        if not elements:
            return ['the .dfu holds no firmware']
        elements = sorted(elements, key=lambda item: item[0])
        addresses = [address for address, _ in elements]
        if addresses != [FLASH_START, PARTB_START]:
            problems.append('the .dfu parts are at %s, not 0x08000000 and 0x08028000' %
                            ', '.join('0x%08X' % a for a in addresses))
        part_a = next((data for address, data in elements if address == FLASH_START), None)
        part_b = next((data for address, data in elements if address == PARTB_START), None)
        if part_a is None:
            problems.append('part A at 0x08000000 is missing')
        else:
            problems.extend(vector_problems(part_a, FLASH_START, 'part A'))
            if FLASH_START + len(part_a) > STOCK_SLOT0:
                problems.append('part A runs into the stock calibration slot at 0x%08X' % STOCK_SLOT0)
        if part_b is None:
            problems.append('part B at 0x08028000 is missing')
        elif len(part_b) < 16:
            problems.append('part B is too short')
        else:
            head, build = struct.unpack_from('<II', part_b, 0)
            tail, tail_build = struct.unpack_from('<II', part_b, len(part_b) - 8)
            if head != PARTB_MAGIC:
                problems.append('part B does not start with its DT2B mark')
            if tail != (PARTB_MAGIC ^ 0xFFFFFFFF):
                problems.append('part B does not end with its mark')
            if build != tail_build:
                problems.append('the two part B marks carry different build numbers')
            if PARTB_START + len(part_b) > 0x0802D800:
                problems.append("part B runs into DipStick's calibration slots")
        page = 0x800
        for address, data in elements:
            first = address // page * page
            last = ((address + len(data) + page - 1) // page) * page
            if last > STOCK_SLOT0 and first < STOCK_SLOT1:
                problems.append('installing the .dfu would erase the stock calibration slot')
            if last > 0x0802D800:
                problems.append("installing the .dfu would erase into DipStick's calibration slots")
    elif model == 'H':
        if fmt != 'bin' or not path.lower().endswith('.bin'):
            return ['a 2.8" H file must be a .bin']
        if size >= 0x20000:
            return ['the .bin is %d bytes; that is a full backup or too big for a firmware file' % size]
        with open(path, 'rb') as f:
            image = f.read()
        problems.extend(vector_problems(image, FLASH_START, 'the image'))
    else:
        if fmt != 'bin' or not path.lower().endswith('.bin'):
            return ['a %s file must be a .bin' % model]
        if size < 1024:
            problems.append('the .bin is too short to be firmware')
    return problems


def now_iso():
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def write_manifest(out, builds, repo):
    names = [build.get('file') for build in builds]
    if len(names) != len(set(names)):
        fail('two builds use the same file name; rename one of the --file entries')
    builds.sort(key=lambda entry: entry.get('published') or '', reverse=True)
    builds.sort(key=lambda entry: (
        MODEL_ORDER[entry['model']],
        {'local': 0, 'release': 1, 'test': 2}.get(entry.get('channel'), 3),
        VARIANTS[entry['model']].index(entry['variant'])
    ))
    unique_ids(builds)
    manifest = {
        'schema': 1,
        'generated': now_iso(),
        'repo': repo,
        'builds': builds
    }
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, 'manifest.json')
    part = path + '.part'
    with open(part, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, indent=2)
        f.write('\n')
    os.replace(part, path)
    return path


def clean_out(out, keep_names, keep):
    if keep:
        return []
    removed = []
    for name in os.listdir(out):
        if name in keep_names:
            continue
        if name.lower().endswith(('.bin', '.dfu', '.part')):
            os.remove(os.path.join(out, name))
            removed.append(name)
    return removed


def entry_from_candidate(candidate, out, repo, token, timeout):
    release = candidate['release']
    asset = candidate['asset']
    info = candidate['info']
    tag = candidate['tag']
    name = os.path.basename(asset.get('name', ''))
    if not re.fullmatch(r'[A-Za-z0-9._-]+', name):
        fail('unexpected asset name: %r' % name)
    url = asset.get('browser_download_url')
    if not url:
        fail('the release asset %s has no download URL' % name)
    dest = os.path.join(out, name)
    print('  %s  (%s)' % (name, tag))
    digest, size = download_url(url, dest, token, timeout)
    if asset.get('size') and size != asset['size']:
        fail('%s came back as %d bytes, not %d' % (name, size, asset['size']))
    problems = check_file(dest, info['model'], info['format'])
    if problems:
        fail('%s is not usable: %s' % (name, '; '.join(problems)))
    return {
        'id': make_id(info, tag),
        'model': info['model'],
        'variant': info['variant'],
        'channel': candidate['channel'],
        'tag': tag,
        'version': info['version'],
        'label': info['label'],
        'file': name,
        'format': info['format'],
        'size': size,
        'sha256': digest,
        'published': candidate['published'],
        'prerelease': bool(release.get('prerelease')),
        'release_url': release_url(repo, tag),
        'asset_url': url,
        'source': 'github'
    }


def entry_from_local(spec, out, default_version):
    info = parse_file_spec(spec, default_version)
    src = os.path.abspath(spec.split('=', 1)[1])
    name = os.path.basename(src)
    if not re.fullmatch(r'[A-Za-z0-9._-]+', name):
        fail('unexpected file name: %r' % name)
    os.makedirs(out, exist_ok=True)
    dest = os.path.join(out, name)
    if os.path.abspath(src) != os.path.abspath(dest):
        shutil.copyfile(src, dest)
    problems = check_file(dest, info['model'], info['format'])
    if problems:
        fail('%s is not usable: %s' % (name, '; '.join(problems)))
    print('  %s  (local %s %s)' % (name, info['model'], info['variant']))
    return {
        'id': make_id(info, 'local'),
        'model': info['model'],
        'variant': info['variant'],
        'channel': 'local',
        'tag': 'local',
        'version': info['version'],
        'label': info['label'],
        'file': name,
        'format': info['format'],
        'size': os.path.getsize(dest),
        'sha256': sha256_file(dest),
        'published': now_iso(),
        'prerelease': False,
        'release_url': '',
        'asset_url': '',
        'source': 'local'
    }


def verify_dir(out):
    path = os.path.join(out, 'manifest.json')
    if not os.path.isfile(path):
        fail('no manifest.json in %s' % out)
    try:
        with open(path, encoding='utf-8') as f:
            manifest = json.load(f)
    except (OSError, ValueError) as error:
        fail('could not read %s: %s' % (path, error))
    builds = manifest.get('builds')
    if not isinstance(builds, list):
        fail('%s has no builds list' % path)
    problems = []
    seen_ids = set()
    print('%s: %d builds, generated %s' % (path, len(builds), manifest.get('generated', 'unknown')))
    for entry in builds:
        name = entry.get('file', '?')
        model = entry.get('model', '?')
        entry_id = entry.get('id', '')
        if not entry_id or entry_id in seen_ids:
            problems.append('%s: missing or duplicate id %r' % (name, entry_id))
        seen_ids.add(entry_id)
        if model not in MODELS:
            problems.append('%s: unknown model %r' % (name, model))
        if entry.get('variant') not in VARIANTS.get(model, ()):
            problems.append('%s: unknown variant %r' % (name, entry.get('variant')))
        if entry.get('channel') not in ('release', 'test', 'local'):
            problems.append('%s: unknown channel %r' % (name, entry.get('channel')))
        path2 = os.path.join(out, name)
        if not os.path.isfile(path2):
            problems.append('%s: the file is missing' % name)
            print('  MISSING  %s' % name)
            continue
        size = os.path.getsize(path2)
        if entry.get('size') != size:
            problems.append('%s: the manifest says %s bytes, the file is %d' % (name, entry.get('size'), size))
        digest = sha256_file(path2)
        if entry.get('sha256') != digest:
            problems.append('%s: the SHA-256 does not match the manifest' % name)
        problems.extend('%s: %s' % (name, text) for text in check_file(path2, model, entry.get('format')))
        print('  ok %-4s %-7s %8d  %s' % (model, entry.get('channel'), size, name))
    if problems:
        print('')
        for problem in problems:
            print('PROBLEM: ' + problem)
    else:
        print('All files, sizes, SHA-256s and image checks agree.')
    return problems


def run_releases(args):
    token = args.token or os.environ.get('GITHUB_TOKEN')
    releases = fetch_releases(args.repo, token, args.release, args.max_pages, args.timeout)
    print('Releases seen: %d' % len(releases))
    chosen = collect_candidates(releases, args.include_test, bool(args.release))
    if not chosen:
        fail('no matching release files found')
    os.makedirs(args.out, exist_ok=True)
    keys = sorted(chosen, key=lambda key: (
        MODEL_ORDER[key[0]],
        {'release': 0, 'test': 1}.get(key[2], 2),
        VARIANTS[key[0]].index(key[1])
    ))
    builds = [entry_from_candidate(chosen[key], args.out, args.repo, token, args.timeout)
              for key in keys]
    removed = clean_out(args.out, {build['file'] for build in builds}, args.keep)
    if removed:
        print('Removed stale files: ' + ', '.join(removed))
    manifest = write_manifest(args.out, builds, args.repo)
    print('Wrote %s (%d builds).' % (manifest, len(builds)))
    for build in builds:
        print('  %-4s %-6s %-8s %-10s %8d  %s' % (
            build['model'], build['variant'], build['channel'], build['version'],
            build['size'], build['file']))


def run_local(args):
    if not args.file:
        fail('--file is needed when not using GitHub releases')
    names = [os.path.basename(spec.split('=', 1)[1]) for spec in args.file]
    if len(names) != len(set(names)):
        fail('two --file entries have the same file name; rename one')
    os.makedirs(args.out, exist_ok=True)
    builds = [entry_from_local(spec, args.out, args.version) for spec in args.file]
    removed = clean_out(args.out, {build['file'] for build in builds}, args.keep)
    if removed:
        print('Removed stale files: ' + ', '.join(removed))
    manifest = write_manifest(args.out, builds, args.repo)
    print('Wrote %s (%d builds).' % (manifest, len(builds)))


def self_test():
    """An offline test: make small valid files and check the whole flow."""
    with tempfile.TemporaryDirectory() as work:
        source = os.path.join(work, 'source')
        out = os.path.join(work, 'out')
        os.makedirs(source)

        def vectors(size, fill=0xA5, reset=0x08000101):
            data = bytearray([fill]) * size
            struct.pack_into('<II', data, 0, 0x20000100, reset)
            return bytes(data)

        def part_b(size=0x1000, build=0x12345678):
            data = bytearray([0x5A]) * size
            struct.pack_into('<II', data, 0, PARTB_MAGIC, build)
            struct.pack_into('<II', data, size - 8, PARTB_MAGIC ^ 0xFFFFFFFF, build)
            return bytes(data)

        h4 = os.path.join(source, 'NanoVNA-H4_DipStick-DT-2.01.dfu')
        dfuse_pack.pack(h4, [(0x08000000, vectors(0x1000)), (0x08028000, part_b())])
        h = os.path.join(source, 'NanoVNA-H_DipStick-Lite-0.16.bin')
        with open(h, 'wb') as f:
            f.write(vectors(0x1000))
        h_smith = os.path.join(source, 'NanoVNA-H_DipStick-Lite-0.16-smith.bin')
        with open(h_smith, 'wb') as f:
            f.write(vectors(0x1000, 0xA6))
        fv2d = os.path.join(source, 'NanoVNA-FV2_DipStick-V0.17.bin')
        with open(fv2d, 'wb') as f:
            f.write(bytes([0x11]) * 0x2000)
        fv2c = os.path.join(source, 'NanoVNA-FV2-RevC_DipStick-V0.17.bin')
        with open(fv2c, 'wb') as f:
            f.write(bytes([0x12]) * 0x2000)
        fv3 = os.path.join(source, 'NanoVNA-FV3_DipStick-V0.3.bin')
        with open(fv3, 'wb') as f:
            f.write(bytes([0x13]) * 0x2000)

        main([
            '--out', out,
            '--file', 'H4:standard=' + h4,
            '--file', 'H:standard=' + h,
            '--file', 'H:smith=' + h_smith,
            '--file', 'FV2:RevD=' + fv2d,
            '--file', 'FV2:RevC=' + fv2c,
            '--file', 'FV3:standard=' + fv3
        ])
        problems = verify_dir(out)
        if problems:
            fail('self-test verify failed: ' + '; '.join(problems))
        with open(os.path.join(out, 'manifest.json'), encoding='utf-8') as f:
            manifest = json.load(f)
        builds = manifest['builds']
        if len(builds) != 6:
            fail('self-test expected 6 builds, got %d' % len(builds))
        models = sorted(build['model'] for build in builds)
        if models != ['FV2', 'FV2', 'FV3', 'H', 'H', 'H4']:
            fail('self-test found unexpected models: %s' % models)
        if not any(build['variant'] == 'smith' for build in builds):
            fail('self-test lost the Smith chart variant')
        if not any(build['variant'] == 'RevC' for build in builds):
            fail('self-test lost the F V2 Rev.C file')
        print('Checking that a changed file is noticed (the PROBLEM lines below are expected)...')
        with open(os.path.join(out, builds[0]['file']), 'ab') as f:
            f.write(b'x')
        if not verify_dir(out):
            fail('self-test did not notice a changed file')
        print('SELF-TEST PASSED')


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--out', default=DEFAULT_OUT,
                        help='where to put manifest.json and the firmware files (default: %(default)s)')
    parser.add_argument('--repo', default=DEFAULT_REPO,
                        help='GitHub repository (default: %(default)s)')
    parser.add_argument('--release', action='append', default=[],
                        help='use this release tag (repeatable; default: the newest of each build)')
    parser.add_argument('--include-test', action='store_true',
                        help='also take the newest test build of each model and variant')
    parser.add_argument('--file', action='append', default=[],
                        help='MODEL[:VARIANT]=PATH to add a local file (repeatable)')
    parser.add_argument('--version', default=None,
                        help='version to show for local files whose names do not carry one')
    parser.add_argument('--keep', action='store_true',
                        help='keep firmware files in the output folder that this run did not make')
    parser.add_argument('--token', default=None,
                        help='GitHub token (default: GITHUB_TOKEN)')
    parser.add_argument('--max-pages', type=int, default=3,
                        help='how many pages of 100 releases to read (default: %(default)s)')
    parser.add_argument('--timeout', type=int, default=120,
                        help='seconds to wait for GitHub (default: %(default)s)')
    parser.add_argument('--verify', action='store_true',
                        help='check an existing manifest and its files, without the network')
    parser.add_argument('--self-test', action='store_true',
                        help='run the offline self-test')
    args = parser.parse_args(argv)

    if args.self_test:
        self_test()
        return
    if args.verify:
        problems = verify_dir(args.out)
        if problems:
            raise SystemExit(1)
        return
    if args.file:
        run_local(args)
    else:
        run_releases(args)


if __name__ == '__main__':
    main()
