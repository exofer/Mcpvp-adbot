import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

function validUserId(userId) {
  return typeof userId === 'string' && /^\d{1,20}$/.test(userId);
}

async function readMarker(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return '';
  }
}

export async function readDiscordControl(directory, userId) {
  if (!directory || !validUserId(userId)) return { paused: false, mode: '', historyVersion: '' };

  const [mode, historyVersion] = await Promise.all([
    readMarker(join(directory, `${userId}.mode`)),
    readMarker(join(directory, `${userId}.history`)),
  ]);
  return { paused: mode.startsWith('pause:'), mode, historyVersion };
}

export async function updateDiscordControl(directory, action, userId) {
  if (!['pause', 'resume', 'clear'].includes(action) || !validUserId(userId)) {
    throw new Error('Specify pause, resume, or clear, followed by a numeric Discord user ID');
  }

  await mkdir(directory, { recursive: true });
  const version = randomUUID();
  const target = join(directory, `${userId}.${action === 'clear' ? 'history' : 'mode'}`);
  const temp = join(directory, `.${version}.tmp`);
  try {
    await writeFile(temp, `${action}:${version}`, { flag: 'wx' });
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}
