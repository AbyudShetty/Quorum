// Private local lifecycle state, not a wire message or a credential. An explicit human stop
// suppresses background recovery until another foreground command/hook requests readiness.
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from './data-dir.js';

const marker = (dataDir: string) => join(dataDir, 'local', 'manual-stop');

export const localServerPaused = async (dataDir: string): Promise<boolean> => {
  try {
    await stat(marker(dataDir));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
};

export const pauseLocalServer = async (dataDir: string): Promise<void> => {
  await ensurePrivateDir(dataDir);
  await mkdir(join(dataDir, 'local'), { recursive: true });
  await writePrivateFile(marker(dataDir), 'manual\n');
};

export const resumeLocalServer = (dataDir: string): Promise<void> =>
  rm(marker(dataDir), { force: true });
