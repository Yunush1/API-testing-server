import https from 'node:https';

export class EgressError extends Error {
  name = 'EgressError';
  constructor(cause, { sent, timedOut }) {
    super('The outbound request failed.', { cause });
    this.sent = sent; // whether the API may have received the request
    this.timedOut = timedOut;
  }
}

/**
 * Sends one HTTPS request on a new connection. node:https never follows redirects or retries,
 * and an explicit agent without proxyEnv ignores proxy environment variables.
 */
export function exchange({ url, method, headers = [], body = null }, { lookup, ca, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    let sent = false;
    let timedOut = false;
    let settled = false;

    const agent = new https.Agent({ keepAlive: false });
    const request = https.request(url, { method, agent, lookup, ca, family: 4, autoSelectFamily: false });

    const settle = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
      request.destroy();
      agent.destroy();
    };
    const fail = (error) => settle(() => reject(new EgressError(error, { sent, timedOut })));

    // One deadline for DNS, connect, TLS, the response headers and the body.
    const timer = setTimeout(() => {
      timedOut = true;
      fail(new Error('Deadline exceeded'));
    }, timeoutMs);

    // Node writes nothing to the API until the TLS handshake has finished.
    request.on('socket', (socket) => socket.once('secureConnect', () => { sent = true; }));
    request.on('error', fail);
    request.on('response', (response) => {
      const chunks = [];
      let size = 0;
      const finish = (truncated) => settle(() => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).subarray(0, maxBytes),
        truncated,
      }));
      response.on('data', (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxBytes) finish(true);
      });
      response.on('end', () => finish(false));
      response.on('error', fail);
      response.on('aborted', () => fail(new Error('Response aborted')));
    });

    request.setHeader('User-Agent', 'api-testing-server');
    for (const [name, value] of headers) request.setHeader(name, value);
    if (body !== null) request.setHeader('Content-Length', Buffer.byteLength(body));
    request.end(body ?? undefined);
  });
}
