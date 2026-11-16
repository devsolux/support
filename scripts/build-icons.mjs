// Rebuilds every file in src-tauri/icons from the SVG masters in src-tauri/icons/source.
// Runs on macOS only: it needs iconutil, ImageMagick for the ICO, and the Playwright Chromium the UI tests use.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const icons = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src-tauri', 'icons');
const master = (name) => readFile(join(icons, 'source', name), 'utf8');
const [detailed, small, tray] = await Promise.all(['icon.svg', 'icon-small.svg', 'tray.svg'].map(master));

const forSize = (size) => (size < 48 ? small : detailed);
// macOS keeps Apple's 100 px margin. Windows and Linux have no shared tile grid, so the tile fills the canvas there.
const fullBleed = (svg) => svg.replace(/viewBox="[^"]+"/, 'viewBox="100 100 824 824"');

const browser = await chromium.launch();
const page = await browser.newPage();
const work = await mkdtemp(join(tmpdir(), 'support-icons-'));

async function render(svg, size, path) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(
    `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>${svg}`,
  );
  await writeFile(path, await page.screenshot({ omitBackground: true, type: 'png' }));
}

try {
  await render(detailed, 1024, join(icons, 'icon.png'));
  await render(fullBleed(small), 32, join(icons, '32x32.png'));
  await render(fullBleed(detailed), 128, join(icons, '128x128.png'));
  await render(fullBleed(detailed), 256, join(icons, '128x128@2x.png'));
  // tray-icon draws this at 22 pt, so 44 px stays sharp on a Retina menu bar.
  await render(tray, 44, join(icons, 'tray-template.png'));

  const iconset = join(work, 'icon.iconset');
  await mkdir(iconset);
  for (const points of [16, 32, 128, 256, 512]) {
    await render(forSize(points), points, join(iconset, `icon_${points}x${points}.png`));
    await render(forSize(points * 2), points * 2, join(iconset, `icon_${points}x${points}@2x.png`));
  }
  execFileSync('iconutil', ['--convert', 'icns', '--output', join(icons, 'icon.icns'), iconset]);

  const layers = [];
  for (const size of [16, 20, 24, 32, 40, 48, 64, 256]) {
    const layer = join(work, `ico-${size}.png`);
    await render(fullBleed(forSize(size)), size, layer);
    layers.push(layer);
  }
  execFileSync('magick', [...layers, join(icons, 'icon.ico')]);
} finally {
  await browser.close();
  await rm(work, { recursive: true, force: true });
}
