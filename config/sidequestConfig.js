const path = require('path');
const { pathToFileURL } = require('url');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const REPORT_QUEUE_NAME = process.env.REPORT_QUEUE_NAME || 'reports';

function getSidequestMysqlConfig() {
  if (process.env.DATABASE_URL && process.env.DATABASE_URL.startsWith('mysql')) {
    return process.env.DATABASE_URL;
  }

  return {
    client: 'mysql2',
    connection: {
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT, 10) || 3306,
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'pos_dbs',
      charset: 'utf8mb4',
    },
    pool: {
      min: 1,
      max: parseInt(process.env.SIDEQUEST_DB_POOL_MAX, 10) || 6,
    },
  };
}

function getSidequestBackendConfig() {
  const driverPath = path.join(__dirname, 'sidequestMariaDbBackend.mjs');
  return {
    driver: pathToFileURL(driverPath).href,
    config: getSidequestMysqlConfig(),
  };
}

function getSidequestCommonOptions(overrides = {}) {
  return {
    backend: getSidequestBackendConfig(),
    queues: [
      {
        name: REPORT_QUEUE_NAME,
        concurrency: parseInt(process.env.REPORT_WORKER_CONCURRENCY, 10) || 1,
        priority: 10,
      },
    ],
    maxConcurrentJobs: parseInt(process.env.REPORT_WORKER_CONCURRENCY, 10) || 1,
    releaseStaleJobsIntervalMin:
      parseInt(process.env.SIDEQUEST_STALE_INTERVAL_MIN, 10) || 2,
    releaseStaleJobsMaxStaleMs:
      parseInt(process.env.SIDEQUEST_MAX_STALE_MS, 10) || 10 * 60 * 1000,
    releaseStaleJobsMaxClaimedMs:
      parseInt(process.env.SIDEQUEST_MAX_CLAIMED_MS, 10) || 60 * 1000,
    cleanupFinishedJobsIntervalMin:
      parseInt(process.env.SIDEQUEST_CLEANUP_INTERVAL_MIN, 10) || 60,
    cleanupFinishedJobsOlderThan:
      parseInt(process.env.SIDEQUEST_CLEANUP_OLDER_THAN_MS, 10) ||
      7 * 24 * 60 * 60 * 1000,
    manualJobResolution: true,
    jobsFilePath: path.join(__dirname, '../sidequest.jobs.js'),
    jobDefaults: {
      queue: REPORT_QUEUE_NAME,
      maxAttempts: 3,
      backoffStrategy: 'exponential',
      retryDelay: 5000,
      timeout: parseInt(process.env.REPORT_JOB_TIMEOUT_MS, 10) || 15 * 60 * 1000,
    },
    ...overrides,
  };
}

module.exports = {
  REPORT_QUEUE_NAME,
  getSidequestMysqlConfig,
  getSidequestBackendConfig,
  getSidequestCommonOptions,
};
