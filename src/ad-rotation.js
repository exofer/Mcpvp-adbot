import { readFile } from 'node:fs/promises';

function toMinute(time) {
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new Error('Active hours must use HH:MM in 24-hour time');
  }
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

function parseSchedule(data) {
  if (!data || !Array.isArray(data.messages) || data.messages.some((message) => typeof message !== 'string' || !message.trim())) {
    throw new Error('Ad schedule messages must be an array of non-empty strings');
  }
  const activeHours = data.activeHours ?? [];
  if (!Array.isArray(activeHours)) throw new Error('Ad schedule activeHours must be an array');
  const windows = activeHours.map((window) => {
    const start = toMinute(window?.start);
    const end = toMinute(window?.end);
    if (start === end) throw new Error('An ad window must have different start and end times');
    return { start, end };
  });
  const timeZone = data.timeZone ?? 'UTC';
  if (typeof timeZone !== 'string' || !timeZone) throw new Error('Ad schedule timeZone must be a valid time zone');
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return { messages: data.messages, windows, clock };
}

function isActive(schedule, now) {
  if (!schedule.windows.length) return true;
  const parts = schedule.clock.formatToParts(now);
  const hour = Number(parts.find(({ type }) => type === 'hour').value);
  const minute = Number(parts.find(({ type }) => type === 'minute').value);
  const time = hour * 60 + minute;
  return schedule.windows.some(({ start, end }) => start < end
    ? time >= start && time < end
    : time >= start || time < end);
}

export function createAdRotation(mc, logger) {
  const file = mc.adScheduleFile;
  if (!file && mc.adSchedule == null) return mc.adMessage ? { nextMessage: () => mc.adMessage } : null;

  let schedule = file ? null : parseSchedule(mc.adSchedule);
  let lastContents;
  let lastError;
  let position = 0;

  async function nextMessage(now, signal) {
    if (file) {
      try {
        const contents = await readFile(file, { encoding: 'utf8', signal });
        if (signal?.aborted) return null;
        if (contents !== lastContents) {
          const updated = parseSchedule(JSON.parse(contents));
          if (JSON.stringify(schedule?.messages) !== JSON.stringify(updated.messages)) position = 0;
          schedule = updated;
          lastContents = contents;
        }
        lastError = undefined;
      } catch (err) {
        if (signal?.aborted) return null;
        if (err.message !== lastError) {
          lastError = err.message;
          logger.warn('mc', `could not reload ad schedule ${file}: ${err.message}`);
        }
      }
    }
    if (!schedule?.messages.length || !isActive(schedule, now ?? new Date())) return null;

    const message = schedule.messages[position];
    position = (position + 1) % schedule.messages.length;
    return message;
  }

  return { nextMessage };
}
