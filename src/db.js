import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from './db/schema.js';
import { userMethods } from './db/users.js';
import { sourceMethods } from './db/sources.js';
import { applicationMethods } from './db/applications.js';
import { reminderMethods } from './db/reminders.js';

export class BotDatabase {
  constructor(dbPath = './data/bot.db', defaultThreshold = 70) {
    this.isMemory = dbPath === ':memory:';
    const resolvedPath = this.isMemory ? dbPath : path.resolve(dbPath);
    if (!this.isMemory) {
      const dir = path.dirname(resolvedPath);
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(resolvedPath);
    if (!this.isMemory) {
      try {
        fs.chmodSync(resolvedPath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod (e.g. Windows)
      }
    }
    this.defaultThreshold = defaultThreshold;
    this.init();
  }

  init() {
    initializeSchema(this.db, { isMemory: this.isMemory });
  }

  close() {
    this.db.close();
  }
}

Object.assign(
  BotDatabase.prototype,
  userMethods,
  sourceMethods,
  applicationMethods,
  reminderMethods
);
