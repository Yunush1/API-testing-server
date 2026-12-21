import express from 'express';
import { HttpError, log } from '../http.js';
import { evaluate, PolicyDenied } from '../policy.js';
import { WRITE } from './auth.js';
import { REQUESTS_PER_MINUTE } from './db.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NEVER_CONNECTED = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

export function sendRoutes({ catalog, fixtures, audit, worker }) {
  const router = express.Router();
  const policyUser = (user) => ({ name: user.name, canWrite: user.roles.includes(WRITE) });
  const readDraft = ({ draft }) => {
    if (typeof draft !== 'object' || draft === null) throw new HttpError(400, 'The request could not be read.');
    return draft;
  };

  // Testers see approved, enabled entries only, and credentials by name only.
  router.get('/catalog', (req, res) => res.json(catalog.list().filter((api) => api.enabled).map((api) => ({
    ...api,
    routes: api.routes.filter((route) => route.enabled),
    credentials: api.credentials.map(({ id, name }) => ({ id, name })),
  }))));

  router.get('/fixtures', (req, res) => res.json(fixtures.list(req.user.name)));
  router.post('/fixtures', (req, res) => {
    const fixture = fixtures.create(req.user.name);
    if (!fixture) throw new HttpError(409, 'Every simulated IP is in use. Reuse one from the list.');
    res.status(201).json(fixture);
  });

  /** Shows what would be sent. The tester confirms writes after the review, so that rule is skipped here. */
  router.post('/preview', (req, res) => {
    const draft = { ...readDraft(req.body), confirmed: true };
    try {
      const { url, method, headers, simulatedIp } = evaluate(draft, catalog.recordsFor(draft), policyUser(req.user));
      res.json({ allowed: true, url, method, environment: draft.environment, headers, simulatedIp });
    } catch (error) {
      if (!(error instanceof PolicyDenied)) throw error;
      res.json({ allowed: false, message: error.message });
    }
  });

  router.post('/sends', async (req, res) => {
    const draft = readDraft(req.body);
    const { requestId } = req.body;
    const user = policyUser(req.user);
    if (!UUID.test(requestId)) throw new HttpError(400, 'The request ID is not valid.');
    // The browser picks the ID, so a repeated delivery of the same click is refused.
    if (audit.exists(requestId)) throw new HttpError(409, 'This request was already submitted.');

    const records = catalog.recordsFor(draft);
    const entry = { requestId, actor: user.name, api: records.api, route: records.route };
    const refuse = (result, message) => {
      audit.begin({ ...entry, result });
      log('request', { requestId, actor: user.name, result });
      res.json({ requestId, result, message });
    };

    try {
      evaluate(draft, records, user);
    } catch (error) {
      if (!(error instanceof PolicyDenied)) throw error;
      refuse('POLICY_DENIED', error.message);
      return;
    }
    if (audit.overLimit(user.name)) {
      refuse('RATE_LIMITED', `You can send ${REQUESTS_PER_MINUTE} requests per minute. Nothing was sent. Try again shortly.`);
      return;
    }

    // Nothing awaits between the limit check and this insert, so parallel clicks cannot slip past the limit.
    audit.begin({ ...entry, result: 'PENDING' });
    const result = await dispatch({ requestId, user, draft, records }, worker);
    audit.finish(result);
    log('request', { requestId, actor: user.name, result: result.result, status: result.status });
    res.json(result);
  });

  return router;
}

/** Hands the command to the worker once and always resolves to a result. */
async function dispatch(command, worker) {
  const { requestId, records } = command;
  const unavailable = (problem) => ({ requestId, result: 'NETWORK_ERROR', message: `${problem} Nothing was sent.` });
  try {
    const response = await fetch(new URL('/execute', worker.url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${worker.token}` },
      body: JSON.stringify(command),
      redirect: 'error',
      signal: AbortSignal.timeout(worker.timeoutMs),
    });
    if (response.status === 401) return unavailable('The worker rejected the dashboard. Check WORKER_TOKEN.');
    if (!response.ok) throw new Error('Unexpected worker response');
    return await response.json();
  } catch (error) {
    log('worker.failed', { requestId, name: error.name, code: error.cause?.code });
    if (NEVER_CONNECTED.has(error.cause?.code)) return unavailable('The worker is unavailable.');
    if (records.route.method === 'GET') {
      return { requestId, result: 'NETWORK_ERROR', message: 'The worker stopped responding.' };
    }
    return {
      requestId,
      result: 'OUTCOME_UNKNOWN',
      message: 'The worker stopped responding. The change may have been applied. '
        + 'Look up the request ID before sending again.',
    };
  }
}
