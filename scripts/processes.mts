import { exec, execFile, type PromiseWithChild } from 'node:child_process';
import { promisify } from 'node:util';

const [inShell, execute] = [promisify(exec), promisify(execFile)];

// What the process printed. Its input is closed: one that reads it would otherwise wait for ever.
const outputOf = async (running: PromiseWithChild<{ stdout: string }>): Promise<string> => {
  running.child.stdin?.end();
  return (await running).stdout;
};

export const node = (args: readonly string[], cwd: string): Promise<string> => outputOf(execute(process.execPath, args, { cwd }));

// pnpm is pnpm.cmd on Windows, which execFile cannot spawn: there it goes
// through the shell as one string. Everywhere else, no shell.
export const pnpm = (args: readonly string[], cwd: string): Promise<string> =>
  outputOf(process.platform === 'win32' ? inShell(['pnpm', ...args.map((arg) => `"${arg}"`)].join(' '), { cwd }) : execute('pnpm', args, { cwd }));

// Runs every job, `count` of them at a time, and throws the first failure once all have ended.
export const atOnce = async (count: number, jobs: readonly (() => Promise<void>)[]): Promise<void> => {
  const left = [...jobs];
  const failures: unknown[] = [];
  const take = async (): Promise<void> => {
    for (let job = left.shift(); job !== undefined; job = left.shift()) await job().catch((error: unknown) => failures.push(error));
  };
  await Promise.all(Array.from({ length: count }, take));
  if (failures.length > 0) throw failures[0];
};
