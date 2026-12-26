import 'dotenv/config';

import {
  DEFAULT_BQ_DATASET,
  DEFAULT_BQ_PROJECT,
  runBigQueryQuery,
} from '../src/bigquery.js';

const projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT;
const dataset = process.env.BIGQUERY_DATASET || DEFAULT_BQ_DATASET;
const table = `\`${projectId}.${dataset}.bot_events\``;

async function main() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim()) {
    console.error(
      'GOOGLE_SERVICE_ACCOUNT_JSON is not set. Add it to .env or .env.local, then run again.',
    );
    process.exitCode = 1;
    return;
  }

  const top = await runBigQueryQuery({
    projectId,
    query: `SELECT kind, question, COUNT(*) AS count, FROM ${table} WHERE question IS NOT NULL GROUP BY kind, question ORDER BY count DESC LIMIT 15`,
  });
  const failures = await runBigQueryQuery({
    projectId,
    query: `SELECT kind, COUNT(*) AS failures FROM ${table} WHERE ok = FALSE GROUP BY kind ORDER BY failures DESC`,
  });
  const timing = await runBigQueryQuery({
    projectId,
    query: `SELECT kind, ROUND(AVG(duration_ms)) AS avg_ms, COUNT(*) AS calls FROM ${table} WHERE duration_ms IS NOT NULL GROUP BY kind ORDER BY kind`,
  });

  console.log('Top questions:');
  if (top.length === 0) {
    console.log('  (none yet)');
  }
  for (const row of top) {
    console.log(`  ${row.count}x [${row.kind}] ${row.question}`);
  }

  console.log('\nFailures (ok = false):');
  if (failures.length === 0) {
    console.log('  0');
  }
  for (const row of failures) {
    console.log(`  ${row.failures} [${row.kind}]`);
  }

  console.log('\nAverage response time by kind:');
  if (timing.length === 0) {
    console.log('  (no timed rows yet)');
  }
  for (const row of timing) {
    console.log(`  ${row.kind}: ${row.avg_ms} ms average over ${row.calls} events`);
  }
}

main().catch((error) => {
  console.error(`logs:summary failed: ${error?.message ?? error}`);
  process.exitCode = 1;
});
