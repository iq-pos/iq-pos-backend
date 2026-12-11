require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { Sidequest } = require('sidequest');
const { getSidequestCommonOptions } = require('../config/sidequestConfig');
const { ensureReportGenerationJobsSchema } = require('../config/ensureSchema');
const {
  reconcileInterruptedJobsOnWorkerBoot,
} = require('../services/reportGenerationService');

let stopping = false;

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n🛑 [ReportWorker] Received ${signal}. Shutting down Sidequest cleanly...`);
  try {
    await Sidequest.stop();
  } catch (err) {
    console.error('⚠️  [ReportWorker] Error during Sidequest.stop():', err.message);
  }
  process.exit(0);
}

async function main() {
  console.log('🚀 [ReportWorker] Initializing schema & Sidequest engine...');
  await ensureReportGenerationJobsSchema();

  const dashboardEnabled = process.env.SIDEQUEST_DASHBOARD_ENABLED === 'true';
  const dashboardPort = parseInt(process.env.SIDEQUEST_DASHBOARD_PORT, 10) || 8678;

  const options = getSidequestCommonOptions({
    // Worker runs in its own dedicated OS process while using worker threads per job
    fork: false,
    runner: 'thread',
    minThreads: 1,
    maxThreads: parseInt(process.env.REPORT_WORKER_THREADS, 10) || 2,
    gracefulShutdown: false,
    dashboard: {
      enabled: dashboardEnabled,
      port: dashboardPort,
    },
  });

  await Sidequest.start(options);
  await reconcileInterruptedJobsOnWorkerBoot();

  console.log(
    `✅ [ReportWorker] Sidequest worker started (queue="${options.queues[0].name}", concurrency=${options.queues[0].concurrency}, dashboard=${dashboardEnabled ? dashboardPort : 'disabled'})`
  );
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

main().catch((err) => {
  console.error('❌ [ReportWorker] Fatal startup error:', err);
  process.exit(1);
});
