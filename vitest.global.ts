import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * One temporary folder for a whole test run, removed when the run ends (TASK-113). The tests create thousands of
 * databases, 1.4 GB in a full run, and used to leave them behind until the disk of the machine was full.
 * The workers, and the processes that tests start, get the folder as their `os.tmpdir()`.
 * `AGENTROPY_KEEP_TEST_FILES=1` keeps it, to look at a database after a failure.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'agentropy-tests-'));
  // Node.js reads TMPDIR, and TEMP or TMP on Windows.
  const names = ['TMPDIR', 'TEMP', 'TMP'] as const;
  const before = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) process.env[name] = dir;
  const remove = () => {
    if (process.env.AGENTROPY_KEEP_TEST_FILES) {
      console.log(`Test files are kept in ${dir}`);
      return;
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // A process that is still ending can hold a file open. That is no reason to fail the run.
    }
    if (existsSync(dir))
      console.warn(`Test files could not all be removed: ${dir}`);
  };
  // An interrupted run (Ctrl+C) ends the process without the function returned below.
  process.once('exit', remove);
  return () => {
    process.off('exit', remove);
    for (const [name, value] of before)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    remove();
  };
}
