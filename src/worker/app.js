import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { execute } from './execute.js';
import { errorHandler, log } from '../http.js';

const digest = (value) => createHash('sha256').update(value).digest();

export function createWorker(config) {
  const expected = digest(`Bearer ${config.token}`);
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    if (timingSafeEqual(digest(req.get('authorization') ?? ''), expected)) return next();
    return res.status(401).json({ message: 'Unauthorized' });
  });

  app.post('/execute', express.json({ limit: '1mb' }), async (req, res) => {
    const result = await execute(req.body, config);
    log('worker.request', { requestId: result.requestId, result: result.result, status: result.status });
    res.json(result);
  });

  app.use(errorHandler);
  return app;
}
