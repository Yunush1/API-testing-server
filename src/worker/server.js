import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isValidHost } from '../policy.js';
import { log } from '../http.js';
import { createWorker } from './app.js';
import { createLookup, isPublicIpv4 } from './dns.js';

export function workerConfig(env) {
  const { WORKER_TOKEN: token = '', GATEWAY_IP: gatewayIp = '', PATH_CHECK_URL: pathCheckUrl = '' } = env;
  if (token.length < 32) throw new Error('WORKER_TOKEN must be at least 32 characters.');
  if (gatewayIp && !isPublicIpv4(gatewayIp)) throw new Error('GATEWAY_IP must be the public IPv4 address of the gateway.');
  if (gatewayIp) {
    const url = URL.canParse(pathCheckUrl) ? new URL(pathCheckUrl) : null;
    if (url?.protocol !== 'https:' || !isValidHost(url.hostname)) {
      throw new Error('PATH_CHECK_URL must be an HTTPS URL that returns the caller\'s IP address as plain text.');
    }
  }
  return {
    token,
    gatewayIp,
    pathCheckUrl,
    allowUnverifiedStaging: env.ALLOW_UNVERIFIED_STAGING === 'true',
    secretsDir: path.resolve(env.SECRETS_DIR || 'secrets'),
    timeoutMs: 15_000,
    pathCheckTimeoutMs: 3_000,
    previewBytes: 1024 * 1024,
    lookup: createLookup(),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = workerConfig(process.env);
  const host = process.env.WORKER_HOST || '127.0.0.1';
  const port = Number(process.env.WORKER_PORT || 8090);
  createWorker(config).listen(port, host, (error) => {
    if (error) throw error;
    log('worker.started', { host, port, gateway: config.gatewayIp || 'not configured' });
  });
}
