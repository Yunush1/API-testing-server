/** Structured logs. Pass identifiers and outcomes only: never URLs, headers, values or bodies. */
export function log(event, fields = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
}

/** An error whose message can be shown to the user. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Parser and database errors can quote the input, so only their type is logged.
export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof HttpError) return res.status(error.status).json({ message: error.message });
  const status = error.status >= 400 && error.status < 500 ? error.status : 500;
  if (status === 500) log('error', { name: error.name, code: error.code, at: error.stack?.match(/\n\s+at (.*)/)?.[1] });
  return res.status(status).json({
    message: status === 413 ? 'The request is too large.'
      : status < 500 ? 'The request could not be read.' : 'Something went wrong on the server.',
  });
}
