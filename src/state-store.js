import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function clone(value) {
  if (value === undefined) {
    return undefined;
  }
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

/**
 * Small JSON-backed state store for the bot's own data: reminders, muted
 * senders, and scheduler markers. Pass no file to keep it in memory (tests).
 */
export function createStateStore({ file = null, logger = console } = {}) {
  function load() {
    if (!file) {
      return {};
    }
    try {
      if (!existsSync(file)) {
        return {};
      }
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (error) {
      logger?.warn?.('State file read failed: %s', error?.message ?? error);
    }
    return {};
  }

  let state = load();

  function save() {
    if (!file) {
      return;
    }
    try {
      mkdirSync(dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(state, null, 2));
      renameSync(temp, file);
    } catch (error) {
      logger?.warn?.('State file save failed: %s', error?.message ?? error);
    }
  }

  return {
    get(key, fallback = null) {
      if (!Object.prototype.hasOwnProperty.call(state, key)) {
        return clone(fallback);
      }
      return clone(state[key]);
    },
    set(key, value) {
      state[key] = clone(value);
      save();
      return clone(value);
    },
    delete(key) {
      if (Object.prototype.hasOwnProperty.call(state, key)) {
        delete state[key];
        save();
      }
    },
    update(mutator) {
      const result = mutator(state);
      save();
      return result;
    },
    snapshot() {
      return clone(state);
    },
  };
}
