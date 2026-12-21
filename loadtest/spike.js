// k6 spike test: a short warm-up, then a sudden surge of virtual users held for a minute,
// then a drop and recovery — to see whether the backend copes with a rush and settles afterwards.
//
// Run:
//   k6 run -e BASE_URL=https://staging.example.com loadtest/spike.js
//   k6 run -e BASE_URL=https://staging.example.com -e PEAK_VUS=300 -e TOKEN=xxxxx loadtest/spike.js
//
// Endpoints come from loadtest/endpoints.json (generate it with from-collection.mjs).
// Start small, test staging or a maintenance window, and read loadtest/README.md first.

import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = (__ENV.BASE_URL || '').replace(/\/+$/, '');
if (!BASE_URL) throw new Error('Set BASE_URL, e.g. -e BASE_URL=https://staging.example.com');

const PEAK = Number(__ENV.PEAK_VUS || 200);     // virtual users at the top of the spike
const BASELINE = Math.max(1, Math.round(PEAK * 0.05));
const PARAM_VALUE = __ENV.PARAM_VALUE || '1';   // fills {placeholders} in paths
const TOKEN = __ENV.TOKEN || '';                // optional bearer token for protected routes

const endpoints = JSON.parse(open('./endpoints.json'));
if (!Array.isArray(endpoints) || endpoints.length === 0) {
  throw new Error('loadtest/endpoints.json is empty — run: node loadtest/from-collection.mjs <collection.json> --base <url>');
}

export const options = {
  scenarios: {
    spike: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: __ENV.WARMUP || '30s', target: BASELINE }, // settle at a light baseline
        { duration: __ENV.RISE || '10s', target: PEAK },       // the spike: sudden surge
        { duration: __ENV.HOLD || '1m', target: PEAK },        // hold the rush
        { duration: __ENV.FALL || '10s', target: BASELINE },   // drop back
        { duration: __ENV.RECOVER || '30s', target: 0 },       // recover
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],                 // under 1% failed requests
    http_req_duration: ['p(95)<800', 'p(99)<2000'], // tune these to your SLOs
  },
};

const fillPath = (p) => p.replace(/\{[^}]+\}/g, PARAM_VALUE);
const sampleBody = (endpoint) => {
  const body = {};
  for (const field of endpoint.bodyFields || []) {
    body[field.name] = field.type === 'number' ? 1 : field.type === 'boolean' ? true : field.type === 'json' ? {} : 'load-test';
  }
  return JSON.stringify(body);
};

export default function () {
  const endpoint = endpoints[Math.floor(Math.random() * endpoints.length)];
  const url = `${BASE_URL}${fillPath(endpoint.path)}`;
  const params = {
    headers: { 'Content-Type': 'application/json', ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}) },
    tags: { endpoint: `${endpoint.method} ${endpoint.path}` },
  };
  const res = endpoint.method === 'GET'
    ? http.get(url, params)
    : http.request(endpoint.method, url, sampleBody(endpoint), params);

  check(res, {
    'reached the server': (r) => r.status !== 0,
    'no server error': (r) => r.status > 0 && r.status < 500,
  });
  sleep(Number(__ENV.SLEEP || 0.5));
}
