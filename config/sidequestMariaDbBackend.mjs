import MysqlBackend from '@sidequest/mysql-backend';
import { safeParseJobData } from '@sidequest/backend';
import { logger } from '@sidequest/core';
import os from 'node:os';

/**
 * Custom Sidequest MySQL/MariaDB backend.
 *
 * `@sidequest/backend`'s default SQLBackend issues `FOR UPDATE SKIP LOCKED`, which requires
 * MySQL >= 8.0.1 or MariaDB >= 10.6.0. MariaDB 10.4.x rejects `SKIP LOCKED` with ER_PARSE_ERROR.
 * This subclass automatically detects server capability once and falls back to `FOR UPDATE` +
 * conditional `state = 'waiting'` claim inside the transaction on older MariaDB servers.
 */
export default class SidequestMariaDbBackend extends MysqlBackend {
  constructor(dbConfig) {
    super(dbConfig);
    this._supportsSkipLocked = null;
  }

  async supportsSkipLocked() {
    if (this._supportsSkipLocked !== null) {
      return this._supportsSkipLocked;
    }
    try {
      const [rows] = await this.knex.raw('SELECT VERSION() AS ver');
      const rawVer = String(rows?.[0]?.ver || '').trim();
      const lower = rawVer.toLowerCase();
      const match = rawVer.match(/^(\d+)\.(\d+)\.(\d+)/);
      if (!match) {
        this._supportsSkipLocked = false;
        return false;
      }
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);

      if (lower.includes('mariadb')) {
        this._supportsSkipLocked = major > 10 || (major === 10 && minor >= 6);
      } else {
        this._supportsSkipLocked =
          major > 8 || (major === 8 && (minor > 0 || patch >= 1));
      }
    } catch {
      this._supportsSkipLocked = false;
    }
    logger('Backend').debug(
      `Database SKIP LOCKED support: ${this._supportsSkipLocked}`
    );
    return this._supportsSkipLocked;
  }

  async claimPendingJob(queue, quantity = 1) {
    if (await this.supportsSkipLocked()) {
      return super.claimPendingJob(queue, quantity);
    }

    const workerName = `sidequest@${os.hostname()}-${process.pid}`;
    const jobs = await this.knex.transaction(async (trx) => {
      const selected = await trx('sidequest_jobs')
        .select('id')
        .where('state', 'waiting')
        .andWhere('queue', queue)
        .andWhere('available_at', '<=', new Date())
        .orderBy('inserted_at', 'asc')
        .limit(quantity)
        .forUpdate();

      if (selected.length === 0) {
        return [];
      }

      const ids = selected.map((job) => job.id);
      await trx('sidequest_jobs')
        .whereIn('id', ids)
        .andWhere('state', 'waiting')
        .update({
          claimed_by: workerName,
          claimed_at: new Date(),
          state: 'claimed',
        });

      return trx('sidequest_jobs')
        .whereIn('id', ids)
        .andWhere('claimed_by', workerName)
        .andWhere('state', 'claimed')
        .select('*');
    });

    return jobs.map(safeParseJobData);
  }
}
