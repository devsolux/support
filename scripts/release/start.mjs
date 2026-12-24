// Starts finished programs. A program that was only built is not yet a program that runs.
import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { APP, capture, run, sleep, version } from './project.mjs';

const STAYS = 12_000;
const ENDS = 20_000;

export function reportsVersion(program, args = [], env = process.env) {
  const { status, stdout, stderr } = capture(program, [...args, '--version'], { env, timeout: 120_000 });
  if (status !== 0 || stdout.trim() !== `${APP} ${version}`)
    throw new Error(`${basename(program)} --version answered "${stdout.trim()}" with ${status}.\n${stderr.trim()}`);
  console.log(`${basename(program)} reports ${stdout.trim()}`);
}

/** Starts the app like SoluxHub, without arguments, and returns it once it has run for a while. */
export async function staysOpen(program, env, { through = [] } = {}) {
  const [command, ...args] = [...through, program];
  const child = spawn(command, args, { env, stdio: 'inherit' });
  const ended = new Promise((done, fail) => {
    child.once('error', fail);
    child.once('exit', (code, signal) => done({ code, signal }));
  });
  const early = await Promise.race([ended, sleep(STAYS)]);
  if (early) throw new Error(`${basename(program)} ended with ${early.code ?? early.signal} right after its start.`);
  return { child, ended };
}

/** macOS only: asks the app to quit like the Dock or SoluxHub would, and expects a clean end. */
export async function startAndQuit(program, env, options) {
  const { child, ended } = await staysOpen(program, env, options);
  try {
    const script = `ObjC.import('AppKit'); $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}).terminate`;
    run('osascript', ['-l', 'JavaScript', '-e', script]);
    const end = await Promise.race([ended, sleep(ENDS)]);
    if (!end) throw new Error(`${basename(program)} did not end after a quit request.`);
    if (end.code !== 0)
      throw new Error(`${basename(program)} ended with ${end.code ?? end.signal} after a quit request.`);
    console.log(`${basename(program)} started without arguments, stayed open and quit cleanly.`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
