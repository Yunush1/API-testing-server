import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { evaluate, PolicyDenied, REQUEST_ID_HEADER } from '../policy.js';
import { EgressError, exchange } from './egress.js';

const SAFE_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-language', 'date', 'age', 'cache-control', 'etag', 'last-modified',
  'expires', 'vary', 'allow', 'retry-after', 'x-request-id', 'x-correlation-id', 'ratelimit', 'ratelimit-policy',
  'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'x-ratelimit-limit', 'x-ratelimit-remaining',
  'x-ratelimit-reset',
];

/** Runs one command from the dashboard and always resolves to a result the tester can read. */
export async function execute({ requestId, user, draft, records }, config) {
  const failed = (result, message) => ({ requestId, result, message });

  let prepared;
  let secret = null;
  try {
    prepared = evaluate(draft, records, user);
    if (records.credential) secret = await readSecret(config.secretsDir, records.credential.secretRef);
  } catch (error) {
    if (error instanceof PolicyDenied) return failed('POLICY_DENIED', error.message);
    throw error;
  }

  const source = await checkNetworkPath(records.api.environment, config);
  if (source.problem) return failed('PATH_UNAVAILABLE', `${source.problem} Nothing was sent.`);

  const headers = [...prepared.headers, [REQUEST_ID_HEADER, requestId]];
  if (secret !== null) headers.push([records.credential.headerName, `${records.credential.prefix}${secret}`]);
  if (prepared.simulatedIp) headers.push([records.api.simulationHeader, prepared.simulatedIp]);

  const about = { networkSource: source.ip, simulatedIp: prepared.simulatedIp };
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const response = await exchange({ ...prepared, headers }, {
      lookup: config.lookup, ca: config.ca, timeoutMs: config.timeoutMs, maxBytes: config.previewBytes,
    });
    return { requestId, ...about, durationMs: elapsed(), ...describeResponse(response, secret) };
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    return { requestId, ...about, durationMs: elapsed(), ...describeFailure(error, prepared.method) };
  }
}

async function readSecret(dir, ref) {
  let value;
  try {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(ref)) throw new Error('Invalid reference');
    value = (await readFile(path.join(dir, ref), 'utf8')).trim();
  } catch {
    value = '';
  }
  if (!/^[\x20-\x7e]+$/.test(value)) {
    throw new PolicyDenied('The worker does not have a usable secret for this credential. Nothing was sent.');
  }
  return value;
}

/**
 * Confirms that traffic leaves through the approved gateway by asking PATH_CHECK_URL which
 * address it sees. This runs before every send, so a changed route is noticed immediately.
 */
async function checkNetworkPath(environment, config) {
  if (!config.gatewayIp) {
    if (environment === 'STAGING' && config.allowUnverifiedStaging) return { ip: null };
    return { problem: 'No approved gateway is configured on the worker.' };
  }
  try {
    const { status, body } = await exchange({ url: config.pathCheckUrl, method: 'GET' }, {
      lookup: config.lookup, ca: config.ca, timeoutMs: config.pathCheckTimeoutMs, maxBytes: 100,
    });
    if (status === 200 && body.toString('utf8').trim() === config.gatewayIp) return { ip: config.gatewayIp };
    return { problem: 'Traffic is not leaving through the approved gateway.' };
  } catch {
    return { problem: 'The approved gateway is unavailable.' };
  }
}

function describeResponse({ status, headers, body, truncated }, secret) {
  // An API that echoes its input must not reveal a credential that testers only know by name.
  const redact = (text) => (secret ? text.replaceAll(secret, '[redacted credential]') : text);
  const text = decode(body, headers['content-type'], truncated);
  const redirected = status >= 300 && status < 400 && status !== 304;
  return {
    result: redirected ? 'REDIRECT_REJECTED' : status >= 400 ? 'API_ERROR' : 'OK',
    message: redirected ? 'The API answered with a redirect. The worker did not follow it.' : null,
    status,
    headers: SAFE_RESPONSE_HEADERS.filter((name) => headers[name] !== undefined)
      .map((name) => ({ name, value: redact(String(headers[name])) })),
    body: text === null ? null : redact(text),
    bodyBytes: body.length,
    truncated,
  };
}

function decode(body, contentType = '', truncated) {
  try {
    const charset = /charset="?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
    // Streaming mode tolerates a character cut in half by the preview limit.
    const text = new TextDecoder(charset, { fatal: true }).decode(body, { stream: truncated });
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

function describeFailure({ sent, timedOut, cause }, method) {
  if (cause?.code === 'EBLOCKED') return { result: 'POLICY_DENIED', message: `${cause.message} Nothing was sent.` };
  if (sent && method !== 'GET') {
    return {
      result: 'OUTCOME_UNKNOWN',
      message: 'The connection ended before the API answered. The change may have been applied. '
        + 'Look up the request ID before sending again.',
    };
  }
  const nothingSent = sent ? '' : ' Nothing was sent.';
  if (timedOut) return { result: 'TIMEOUT', message: `The API did not answer in time.${nothingSent}` };
  return { result: 'NETWORK_ERROR', message: `The worker could not complete the connection to the API.${nothingSent}` };
}
