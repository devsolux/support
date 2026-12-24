// Packs the AppImage with pinned tools and starts it on other distributions than the one that built it.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  APP,
  APP_ID,
  capture,
  crossArguments,
  download,
  fileName,
  filesFolder,
  hostTarget,
  output,
  outputFolder,
  run,
  sleep,
  tauri,
  toolsFolder,
  version,
  withoutSecrets,
} from './project.mjs';
import { reportsVersion } from './start.mjs';

const TAURI_TOOLS = 'https://github.com/tauri-apps/binary-releases/releases/download';
const PLUGIN = 'https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1';
const RUNTIME = 'https://github.com/AppImage/type2-runtime/releases/download/20251108';

// Tauri downloads its AppImage tools without a checksum and one of them without a version. It uses the files below
// instead, because they already are where it looks for them. LINUXDEPLOY_COMMIT_HASH in tauri-bundler names the folder.
const CHECKSUMS = {
  x86_64: {
    AppRun: 'f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f',
    linuxdeploy: '36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62',
    plugin: '992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3',
    runtime: '2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d',
  },
  aarch64: {
    AppRun: '072f17c0895a85c490282fe5395c5007e5fc75da727e553b3b8fb680feb11578',
    linuxdeploy: '556ab80baa98e600aa80f0dcedfb70bca0e1ce7e9f147fb345be3fcc3e91b2b1',
    plugin: '83c292149274965a865dcd44c135cfca8ba28c6b7de3eb628d4b8b5f248af17c',
    runtime: '00cbdfcf917cc6c0ff6d3347d59e0ca1f7f45a6df1a428a0d6d8a78664d87444',
  },
};

// linuxdeploy leaves these out because it expects them on every desktop. The AppImage brings them for a system that has
// none, but the copy of the system comes first: its sound plugins and font settings fit only its own library.
const FALLBACKS = [
  // WebKit opens this one only while it runs. It passes every call on to the driver of the system.
  'libGLESv2.so.2',
  'libasound.so.2',
  'libcom_err.so.2',
  'libfontconfig.so.1',
  'libfreetype.so.6',
  'libfribidi.so.0',
  'libgmp.so.10',
  'libgpg-error.so.0',
  'libharfbuzz.so.0',
];
// glibc, the graphics drivers and what the drivers load themselves. An older copy inside would break a newer driver.
const FROM_SYSTEM =
  /^(?:ld-linux-[\w-]+|lib(?:c|m|dl|pthread|rt|resolv|gcc_s|stdc\+\+|z|expat|drm|gbm|GL|EGL|GLX|GLESv2|GLdispatch|OpenGL|X11|X11-xcb|xcb|wayland-client))\.so\.\d+$/;

/** Part of AppRun. LD_LIBRARY_PATH reaches the processes of WebKit as well. */
export const FALLBACK_HOOK = `#! /usr/bin/env bash
known="$( (ldconfig -p || /sbin/ldconfig -p || /usr/sbin/ldconfig -p) 2> /dev/null | grep -E 'x86-64|AArch64' || true)"
for folder in "$this_dir"/usr/fallback/*; do
  case "$known" in
    *"$(basename "$folder") ("*) ;;
    *) export LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:+$LD_LIBRARY_PATH:}$folder" ;;
  esac
done
`;

const architecture = (target) => target.replace('linux-', '');
const imagePath = (target) => join(filesFolder, fileName(target, '.AppImage'));

async function tools(arch) {
  const sums = CHECKSUMS[arch];
  const linuxdeploy = 'linuxdeploy-07333c6';
  const files = [
    [`${TAURI_TOOLS}/apprun-old/AppRun-${arch}`, sums.AppRun, `tauri/AppRun-${arch}`],
    [
      `${TAURI_TOOLS}/${linuxdeploy}/linuxdeploy-${arch}.AppImage`,
      sums.linuxdeploy,
      `tauri/${linuxdeploy}-${arch}/${linuxdeploy}-${arch}.AppImage`,
    ],
    [
      `${PLUGIN}/linuxdeploy-plugin-appimage-${arch}.AppImage`,
      sums.plugin,
      `tauri/linuxdeploy-plugin-appimage-${arch}/linuxdeploy-plugin-appimage.AppImage`,
    ],
    [`${RUNTIME}/runtime-${arch}`, sums.runtime, `runtime-${arch}`],
  ];
  const paths = [];
  for (const [url, sha256, name] of files) paths.push(await download({ url, sha256, name }));
  const [, , plugin, runtime] = paths;
  return { plugin, runtime };
}

/** The names of the libraries that the programs and libraries in a folder load. */
function neededLibraries(folder) {
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).subarray(0, 4).toString('latin1') === '\x7fELF');
  const names = output('readelf', ['--dynamic', '--wide', ...files]).matchAll(/\(NEEDED\).*\[(.+)\]/g);
  return new Set([...names].map(([, name]) => name));
}

/** Adds the fallback libraries and makes sure that nothing else is missing. */
function complete(appDir) {
  const known = output('ldconfig', ['-p']);
  for (const name of FALLBACKS) {
    const path = known.split('\n').find((line) => line.trim().startsWith(`${name} (`));
    if (!path) throw new Error(`${name} is not installed on this system.`);
    // A folder for each one, so that AppRun can add exactly those that the system does not have.
    mkdirSync(join(appDir, 'usr/fallback', name), { recursive: true });
    copyFileSync(path.split(' => ')[1].trim(), join(appDir, 'usr/fallback', name, name));
  }
  // GTK recognizes even its own icons only with this database.
  mkdirSync(join(appDir, 'usr/share/mime'), { recursive: true });
  copyFileSync('/usr/share/mime/mime.cache', join(appDir, 'usr/share/mime/mime.cache'));
  const inside = new Set(readdirSync(appDir, { recursive: true }).map((path) => basename(path)));
  const missing = [...neededLibraries(appDir)].filter((name) => !inside.has(name) && !FROM_SYSTEM.test(name));
  if (missing.length) throw new Error(`The AppImage needs libraries that it does not contain: ${missing.join(', ')}.`);

  const start = readFileSync(join(appDir, 'AppRun'), 'utf8');
  const last = 'exec "$this_dir"/AppRun.wrapped "$@"';
  if (start.split(last).length !== 2) throw new Error('linuxdeploy wrote another AppRun than expected.');
  writeFileSync(join(appDir, 'apprun-hooks/fallback-libraries.sh'), FALLBACK_HOOK);
  writeFileSync(
    join(appDir, 'AppRun'),
    start.replace(last, () => `source "$this_dir"/apprun-hooks/"fallback-libraries.sh"\n${last}`),
  );
}

export async function pack(target) {
  const { plugin, runtime } = await tools(architecture(target));
  const env = { LDAI_RUNTIME_FILE: runtime, APPIMAGE_EXTRACT_AND_RUN: '1' };
  const folder = join(outputFolder(target), 'bundle/appimage');
  // The file of an earlier version has another name and would stay.
  rmSync(folder, { recursive: true, force: true });
  tauri(['bundle', '--bundles', 'appimage', ...crossArguments(target)], { ...env, XDG_CACHE_HOME: toolsFolder });
  const appDir = join(folder, `${APP}.AppDir`);
  complete(appDir);
  mkdirSync(filesFolder, { recursive: true });
  rmSync(imagePath(target), { force: true });
  // Packs the completed folder again, with the tool that Tauri has just used.
  run(plugin, ['--appdir', appDir], {
    env: { ...withoutSecrets(), ...env, ARCH: architecture(target), LDAI_OUTPUT: imagePath(target) },
  });
  chmodSync(imagePath(target), 0o755);
  checkImage(target, readFileSync(imagePath(target)), readFileSync(runtime));
}

/** Reads the sections and program headers of a 64-bit ELF file. */
function elf(data) {
  const at = (offset) => Number(data.readBigUInt64LE(offset));
  if (data.subarray(0, 4).toString('latin1') !== '\x7fELF' || data[4] !== 2)
    throw new Error('This is no 64-bit program.');
  const headers = Array.from({ length: data.readUInt16LE(56) }, (_, index) =>
    data.readUInt32LE(at(32) + index * data.readUInt16LE(54)),
  );
  const section = (index) => {
    const start = at(40) + index * data.readUInt16LE(58);
    return { name: data.readUInt32LE(start), offset: at(start + 24), size: at(start + 32) };
  };
  const names = section(data.readUInt16LE(62)).offset;
  const sections = Array.from({ length: data.readUInt16LE(60) }, (_, index) => {
    const { name, offset, size } = section(index);
    const start = names + name;
    return { name: data.toString('latin1', start, data.indexOf(0, start)), offset, size };
  });
  return { machine: data.readUInt16LE(18), headers, sections };
}

const MACHINES = { x86_64: 62, aarch64: 183 };
const PT_INTERP = 3;

/** Type 2, the right processor, a static runtime (no libfuse2) that is the pinned one, and no update information. */
export function checkImage(target, image, runtime) {
  if (image.subarray(8, 11).toString('latin1') !== 'AI\x02') throw new Error('This is no AppImage of type 2.');
  const { machine, headers, sections } = elf(image);
  if (machine !== MACHINES[architecture(target)]) throw new Error(`The AppImage is not built for ${target}.`);
  if (headers.includes(PT_INTERP))
    throw new Error('The runtime of the AppImage is not static, so it may need libfuse2.');
  const update = sections.find(({ name }) => name === '.upd_info');
  if (update && image.subarray(update.offset, update.offset + update.size).some(Boolean))
    throw new Error('The AppImage contains update information.');
  const text = sections.find(({ name }) => name === '.text');
  const same = (data) => data.subarray(text.offset, text.offset + text.size);
  if (runtime && !same(image).equals(same(runtime)))
    throw new Error('The AppImage does not contain the pinned runtime.');
}

/** Starts the file on the system that built it. The other distributions follow in a job of their own. */
export function trial(target) {
  const env = { ...withoutSecrets(), APPIMAGE_EXTRACT_AND_RUN: '1' };
  reportsVersion(imagePath(target), [], env);
}

// A current Debian, Fedora and RHEL-compatible system, by digest and from registries without a pull limit. They get
// graphics drivers and a font with its settings, as every desktop has them. Everything else has to come with the AppImage.
const debian = 'RUN apt-get update && apt-get install -y --no-install-recommends';
const dnf =
  'RUN dnf install -y --setopt=install_weak_deps=False mesa-dri-drivers mesa-libEGL mesa-libGL mesa-libgbm dejavu-sans-fonts fontconfig';
const DEBIAN =
  'public.ecr.aws/docker/library/debian:13@sha256:db311a288aef4e4e0a3c2c1de9a948150774c7a16ac449fc117c899faff8902c';
export const DISTRIBUTIONS = {
  debian: `FROM ${DEBIAN}\n${debian} libegl1 libgl1 libgl1-mesa-dri libgbm1 fonts-dejavu-core fontconfig-config\n`,
  fedora: `FROM registry.fedoraproject.org/fedora:45@sha256:eb6cfbd441875644bd3f8df8e43347a667753268b42e856441b271c4c2748e43\n${dnf}\n`,
  rhel: `FROM quay.io/almalinuxorg/almalinux:10@sha256:498b0b31dab82c3be22ac50efb8bf865adce85576495da20de8cedc48b29eec6\n${dnf}\n`,
};
const DISPLAY = `FROM ${DEBIAN}\n${debian} xvfb x11-utils\n`;

/** Shows the finished AppImage on a virtual display in each distribution. */
export async function containers(target = hostTarget(), only = Object.keys(DISTRIBUTIONS)) {
  const image = imagePath(target);
  const platform = ['--platform', target.endsWith('aarch64') ? 'linux/arm64' : 'linux/amd64'];
  // The package servers of a distribution fail now and then. Only this preparation is repeated, never the start itself.
  const build = async (name, file) => {
    const args = ['build', '--quiet', ...platform, '--tag', `support-start-${name}`, '-'];
    for (const pause of [10_000, 30_000]) {
      if (capture('docker', args, { input: file }).ok) return;
      console.log(`The image for ${name} could not be built. Next try in ${pause / 1000} seconds.`);
      await sleep(pause);
    }
    output('docker', args, { input: file });
  };
  const id = `support-start-${process.pid}`;
  const display = `${id}-display`;
  const sockets = ['--volume', `${id}:/tmp/.X11-unix`];
  const names = [display];
  await build('display', DISPLAY);
  try {
    const server = ['Xvfb', ':99', '-ac', '-screen', '0', '1440x960x24', '-nolisten', 'tcp'];
    const shared = ['--ipc', 'shareable', '--shm-size', '512m'];
    output('docker', [
      'run',
      '--detach',
      '--name',
      display,
      ...platform,
      ...shared,
      ...sockets,
      'support-start-display',
      ...server,
    ]);
    for (const name of only) {
      await build(name, DISTRIBUTIONS[name]);
      const container = `${id}-${name}`;
      names.push(container);
      // Containers have no FUSE, so the AppImage unpacks itself. The user has no name and no rights.
      const script = `install -m 755 /package.AppImage /tmp/package.AppImage && cd /tmp && mkdir home && export HOME=/tmp/home
answer=$(./package.AppImage --version) && [ "$answer" = "${APP} ${version}" ] || { echo "--version answered $answer"; exit 1; }
exec ./package.AppImage`;
      output('docker', [
        ...['run', '--detach', '--name', container, ...platform, '--user', '1000:1000'],
        ...['--ipc', `container:${display}`, ...sockets, '--volume', `${image}:/package.AppImage:ro`],
        ...['--env', 'DISPLAY=:99', '--env', 'APPIMAGE_EXTRACT_AND_RUN=1'],
        ...[`support-start-${name}`, 'sh', '-euc', script],
      ]);
      await showsWindow(name, container, display);
      run('docker', ['rm', '--force', container]);
    }
  } finally {
    for (const name of names) capture('docker', ['rm', '--force', name]);
    capture('docker', ['volume', 'rm', '--force', id]);
  }
}

async function showsWindow(name, container, display) {
  const running = () =>
    capture('docker', ['inspect', '--format', '{{.State.Running}}', container]).stdout.trim() === 'true';
  const window = () =>
    capture('docker', ['exec', '--env', 'DISPLAY=:99', display, 'xwininfo', '-root', '-tree'])
      .stdout.split('\n')
      .find((line) => line.includes(`"${APP}": (`));
  const fail = (text) => {
    const { stdout, stderr } = capture('docker', ['logs', '--tail', '60', container]);
    throw new Error(`${name}: ${text}\n${stdout}${stderr}`);
  };
  let found;
  for (let second = 0; second < 90 && !found; second += 1) {
    if (!running()) fail('the AppImage ended early.');
    found = window();
    await sleep(1000);
  }
  if (!found) fail('the AppImage shows no window.');
  if (!found.includes(`"${APP_ID}"`) && !found.toLowerCase().includes(`"${APP_ID}"`))
    fail(`the window does not carry the app ID: ${found.trim()}`);
  await sleep(10_000);
  if (!running()) fail('the AppImage ended after it had shown its window.');
  console.log(`${name}: reports its version, shows its window and stays open: ${found.trim()}`);
}
