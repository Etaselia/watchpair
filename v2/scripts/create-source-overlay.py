#!/usr/bin/env python3
"""Materialize complete source from a verified base and explicit source revisions."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import tarfile
from native_source_overrides import validate_windows_overrides
from linux_source_deltas import prepare_linux_delta

OTEL_SOURCE_NAME = 'opentelemetry-cpp-v1.30.0.tar.gz'
OTEL_SOURCE_SHA256 = '85aae7a42d7b71d17e510ddebc85db622d9078cc6d29cf9fb7373014b063859f'
OTEL_LICENSE_PATH = 'licenses/opentelemetry-cpp-LICENSE'


def sha(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def load(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--base-source-kit', type=Path, required=True)
    parser.add_argument('--windows-bundle', type=Path, required=True)
    parser.add_argument('--linux-bundle', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--linux-source-delta', type=Path,
                        help='Authenticated collector cache for every changed Ubuntu source revision')
    parser.add_argument('--otel-cpp-source', type=Path, help='Pinned source archive for the optional static desktop SDK')
    parser.add_argument('--windows-native-recipe', type=Path,
                        help='Exact build recipe for a reused Windows native override')
    args = parser.parse_args()
    base, output = args.base_source_kit.resolve(), args.output.resolve()
    receipt = load(base / 'source-kit.json')
    if not receipt['complete'] or output.exists():
        parser.error('Use a complete base kit and a fresh output directory')
    for row in receipt['files']:
        file = base / row['path']
        if file.is_symlink() or base not in file.resolve().parents or sha(file) != row['sha256']:
            raise ValueError('The base source kit failed verification')
    windows, linux = (load(bundle / 'runtime-manifest.json')
                      for bundle in (args.windows_bundle, args.linux_bundle))
    otel_bundles = [bundle for bundle in (args.windows_bundle, args.linux_bundle)
                    if (bundle / OTEL_LICENSE_PATH).is_file()]
    if bool(otel_bundles) != bool(args.otel_cpp_source):
        parser.error('Supply the pinned OpenTelemetry C++ archive when shipping desktop tracing')
    if args.otel_cpp_source:
        if sha(args.otel_cpp_source) != OTEL_SOURCE_SHA256:
            parser.error('OpenTelemetry C++ source archive checksum differs from the release pin')
        with tarfile.open(args.otel_cpp_source, 'r:gz') as archive:
            license_text = archive.extractfile('opentelemetry-cpp-1.30.0/LICENSE').read()
        if any((bundle / OTEL_LICENSE_PATH).read_bytes() != license_text for bundle in otel_bundles):
            parser.error('The bundled OpenTelemetry license must match the verified source archive')
    if windows['version'] != linux['version']:
        raise ValueError('Platform versions differ')
    old_windows = load(base / 'build-inputs/windows-runtime-manifest.json')
    package_set = lambda manifest: {(row['base'], row['version']) for row in manifest['runtimePackages']}
    if package_set(windows) != package_set(old_windows):
        raise ValueError('Windows dependencies changed; collect a new complete source kit')
    if (args.linux_bundle / 'runtime-sdk.tsv').read_bytes() != (base / 'build-inputs/linux-runtime-sdk.tsv').read_bytes():
        raise ValueError('Linux SDK dependencies changed; collect a new complete source kit')
    linux_delta = prepare_linux_delta(base, args.linux_bundle, args.linux_source_delta)
    project = Path(__file__).resolve().parents[1]
    source_archives = [{'name': Path(row['path']).name, 'sha256': row['sha256']} for row in receipt['files']
                       if row['path'].startswith('dependencies/')]
    override_inputs = validate_windows_overrides(windows, args.windows_bundle, project, source_archives,
                                                 recipe_snapshot=args.windows_native_recipe)
    output.mkdir(parents=True)
    # Reuse the full collector's exclusion policy for profiles, outputs and keys.
    from importlib.util import spec_from_file_location, module_from_spec
    spec = spec_from_file_location('source_kit', project / 'scripts/create-source-kit.py')
    collector = module_from_spec(spec)
    spec.loader.exec_module(collector)
    for file in project.rglob('*'):
        relative = file.relative_to(project)
        if any(part in {'node_modules', 'dist', '.git', '__pycache__', 'outputs', 'profiles', 'data', '.cache'}
               or collector.private(Path(part)) for part in relative.parts):
            continue
        if file.is_symlink():
            raise ValueError('Unexpected source symlink')
        if file.is_file():
            target = output / 'watchpair/v2' / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
    shutil.copytree(base / 'watchpair/docs', output / 'watchpair/docs')
    shutil.copyfile(project.parent / 'docs/watchpair-v2-plan.md', output / 'watchpair/docs/watchpair-v2-plan.md')
    shutil.copyfile(project.parent / 'LICENSE', output / 'watchpair/LICENSE')
    (output / 'build-inputs').mkdir()
    for label, bundle in (('windows', args.windows_bundle), ('linux', args.linux_bundle)):
        for name in ('runtime-manifest.json', 'build-info.json', 'runtime-packages.tsv', 'runtime-sources.tsv', 'runtime-sdk.tsv'):
            if (bundle / name).is_file():
                shutil.copyfile(bundle / name, output / 'build-inputs' / f'{label}-{name}')
    for file in override_inputs:
        shutil.copyfile(file, output / 'build-inputs' / f'windows-{file.name}')
    if args.windows_native_recipe is not None:
        target = output / 'build-inputs/windows-build-libtorrent-matched.ps1'
        shutil.copyfile(args.windows_native_recipe, target)
        validate_windows_overrides(windows, args.windows_bundle, project, source_archives,
                                   recipe_snapshot=target)
    if linux_delta:
        for name, file in linux_delta['files'].items():
            target = output / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, target)
        (output / 'linux-source-receipt.json').write_text(json.dumps(linux_delta['receipt'], indent=2), encoding='utf-8')
        (output / 'build-inputs/linux-source-delta-receipt.json').write_text(json.dumps(linux_delta['deltaReceipt'], indent=2), encoding='utf-8')
    if args.otel_cpp_source:
        target = output / 'dependencies/opentelemetry' / OTEL_SOURCE_NAME
        target.parent.mkdir(parents=True)
        shutil.copyfile(args.otel_cpp_source, target)
    (output / 'README.txt').write_text(
        f"WatchPair {windows['version']} corresponding source\n\n"
        f"Materialize a new complete source kit from the pinned {receipt['version']} base and this overlay. "
        'This version-specific procedure supersedes the older unchanged-only overlay guide. '
        'Remove only watchpair/ and build-inputs/ '
        'from an extracted copy of the base source kit, then extract this overlay into that same directory. '
        'Retain dependencies/ and the Windows source receipt. The overlay replaces the Linux source receipt '
        'when explicit Ubuntu revisions change; its source-kit-relative paths identify the active sources. '
        'Older unused dependency files may remain. This archive supplies the complete new '
        'application source and build inputs, replacing the old snapshot. Verify every assembled file '
        'against source-kit.json before rebuilding. See watchpair/v2/README.md and DISTRIBUTION.md.\n'
        + ('For the shipped Windows libtorrent override, use build-inputs/windows-build-libtorrent-matched.ps1 '
           'with an explicit -SourceArchive and a fresh -BuildDirectory. Its hash is pinned by the native '
           'build receipt.\n' if args.windows_native_recipe else ''),
        encoding='utf-8')
    retained = [row for row in receipt['files'] if row['path'].startswith('dependencies/')
                or row['path'] == 'windows-source-receipt.json'
                or (row['path'] == 'linux-source-receipt.json' and not linux_delta)]
    replacement = [{'path': file.relative_to(output).as_posix(), 'size': file.stat().st_size, 'sha256': sha(file)}
                   for file in sorted(output.rglob('*')) if file.is_file()]
    manifest = {'format': 1, 'version': windows['version'], 'complete': True,
                'baseVersion': receipt['version'], 'baseManifestSha256': sha(base / 'source-kit.json'),
                'files': retained + replacement}
    if linux_delta:
        manifest['dependencyDeltas'] = {'linux-x64': linux_delta['changes']}
    (output / 'source-kit.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
    archive = output.with_name(output.name + '.tar.gz')
    with tarfile.open(archive, 'x:gz') as target:
        for file in sorted(output.rglob('*')):
            if file.is_file():
                target.add(file, arcname=file.relative_to(output).as_posix(), recursive=False)
    print(json.dumps({'archive': str(archive), 'size': archive.stat().st_size, 'sha256': sha(archive),
                      'baseVersion': receipt['version'], 'version': windows['version']}))


if __name__ == '__main__':
    main()
