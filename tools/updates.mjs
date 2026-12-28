#!/usr/bin/env node
// Log one release update in BigQuery:
//   slack-bot-518722.slack_bot_logs.updates
//
// Usage:
//   node tools/updates.mjs \
//     --version v1.2.0 \
//     --title "Short plain title" \
//     --description "Plain description of the change" \
//     --commit abc1234 \
//     --container "passed: server 349/349, voice widget 5/5, offline container" \
//     --notes "Optional notes"
//
// It needs GOOGLE_SERVICE_ACCOUNT_JSON. It uploads one row with a BigQuery
// load job, because the free tier blocks streaming inserts and DML.

import { randomUUID } from 'node:crypto';

import {
  DEFAULT_BQ_DATASET,
  DEFAULT_BQ_PROJECT,
  getGoogleAccessToken,
} from '../src/bigquery.js';

function readArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      continue;
    }
    const key = token.slice(2);
    const eq = key.indexOf('=');
    if (eq >= 0) {
      out[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const value = argv[index + 1];
    if (value !== undefined && !value.startsWith('--')) {
      out[key] = value;
      index += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

function requiredArg(args, key) {
  const value = typeof args[key] === 'string' ? args[key].trim() : '';
  if (!value) {
    throw new Error(`Missing --${key}.`);
  }
  return value;
}

async function main() {
  const args = readArgs(process.argv.slice(2));
  const version = requiredArg(args, 'version');
  const title = requiredArg(args, 'title');
  const description = requiredArg(args, 'description');
  const commit = requiredArg(args, 'commit');
  const containerTest = requiredArg(args, 'container');
  const notes = typeof args.notes === 'string' ? args.notes.trim() : '';

  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set.');
  }
  const credentials = JSON.parse(raw);
  if (typeof credentials.private_key === 'string') {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
  }
  const projectId = process.env.BIGQUERY_PROJECT_ID || DEFAULT_BQ_PROJECT;
  const dataset = process.env.BIGQUERY_DATASET || DEFAULT_BQ_DATASET;
  const table = process.env.BIGQUERY_UPDATES_TABLE || 'updates';

  const row = {
    version,
    released_at: new Date().toISOString(),
    title,
    description,
    commit_sha: commit,
    container_test: containerTest,
    ...(notes ? { notes } : {}),
  };

  const { token } = await getGoogleAccessToken(credentials);
  const boundary = `update_${randomUUID()}`;
  const job = {
    configuration: {
      load: {
        destinationTable: { projectId, datasetId: dataset, tableId: table },
        sourceFormat: 'NEWLINE_DELIMITED_JSON',
        writeDisposition: 'WRITE_APPEND',
        ignoreUnknownValues: true,
      },
    },
  };
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(job),
    `--${boundary}`,
    'Content-Type: application/octet-stream',
    '',
    `${JSON.stringify(row)}\n`,
    `--${boundary}--`,
    '',
  ].join('\r\n');

  const uploadUrl =
    `https://bigquery.googleapis.com/upload/bigquery/v2/projects/` +
    `${encodeURIComponent(projectId)}/jobs?uploadType=multipart`;
  const response = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  const uploadText = await response.text();
  if (!response.ok) {
    throw new Error(
      `BigQuery update upload failed with ${response.status}: ${uploadText.slice(0, 400)}`,
    );
  }
  const uploaded = JSON.parse(uploadText || '{}');
  const jobId = uploaded?.jobReference?.jobId;
  const location = uploaded?.jobReference?.location;

  if (jobId) {
    const jobUrl =
      `https://bigquery.googleapis.com/bigquery/v2/projects/` +
      `${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}` +
      `${location ? `?location=${encodeURIComponent(location)}` : ''}`;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const check = await fetch(jobUrl, {
        headers: { authorization: `Bearer ${token}` },
      });
      const data = await check.json().catch(() => ({}));
      const state = data?.status?.state;
      if (state === 'DONE') {
        if (data?.status?.errorResult) {
          throw new Error(
            `BigQuery update job failed: ${data.status.errorResult.message ?? 'unknown error'}`,
          );
        }
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  console.log(
    `Logged ${version} to ${projectId}.${dataset}.${table}${jobId ? ` (job ${jobId})` : ''}.`,
  );
  console.log(
    JSON.stringify({
      version,
      released_at: row.released_at,
      title,
      commit_sha: commit,
      container_test: containerTest,
    }),
  );
}

main().catch((error) => {
  console.error(error?.message ?? error);
  process.exit(1);
});
