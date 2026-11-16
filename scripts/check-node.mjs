import { fileURLToPath } from 'node:url';

export function checkNodeVersion(version = process.versions.node) {
  const major = Number(version.split('.')[0]);
  if (!Number.isInteger(major) || major < 24) {
    throw new Error(`Support requires Node.js 24 or newer for development. Found v${version}.`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    checkNodeVersion();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
