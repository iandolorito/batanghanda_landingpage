import { createHmac, randomBytes } from 'node:crypto';
import { Pool } from '@neondatabase/serverless';

const MAX_BODY_BYTES = 16_384;
const PAGE_SIZE_MAX = 6;
const RATE_LIMIT_COUNT = 5;
const RATE_LIMIT_WINDOW_SECONDS = 600;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function respond(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function readPageParameter(value, fallback, maximumLength = 9) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value) || value.length > maximumLength) return null;
  return Number(value);
}

function inputText(input, key, maximum) {
  if (!Object.prototype.hasOwnProperty.call(input, key)) return '';
  if (typeof input[key] !== 'string') {
    throw new HttpError(422, `${key[0].toUpperCase()}${key.slice(1)} must be text.`);
  }
  const value = input[key].trim();
  if (Array.from(value).length > maximum) {
    throw new HttpError(422, `${key[0].toUpperCase()}${key.slice(1)} must be ${maximum} characters or fewer.`);
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value)) {
    throw new HttpError(422, `${key[0].toUpperCase()}${key.slice(1)} contains unsupported characters.`);
  }
  return value;
}

async function requestBody(req) {
  let body = req.body;
  if (body === undefined) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'This feedback is too large.');
      chunks.push(chunk);
    }
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new HttpError(400, 'Send a valid JSON feedback object.');
    }
  } else if (typeof body === 'string') {
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) throw new HttpError(413, 'This feedback is too large.');
    try {
      body = JSON.parse(body);
    } catch {
      throw new HttpError(400, 'Send a valid JSON feedback object.');
    }
  } else if (Buffer.byteLength(JSON.stringify(body) ?? '', 'utf8') > MAX_BODY_BYTES) {
    throw new HttpError(413, 'This feedback is too large.');
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'Send a valid JSON feedback object.');
  }
  return body;
}

async function initializeDatabase(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS feedback (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment TEXT NOT NULL DEFAULT '',
    suggestion TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await client.query(`CREATE TABLE IF NOT EXISTS rate_limit_events (
    id BIGSERIAL PRIMARY KEY,
    client_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await client.query('CREATE INDEX IF NOT EXISTS rate_limit_client_time ON rate_limit_events (client_hash, created_at)');
  await client.query('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  await client.query(
    "INSERT INTO settings (key, value) VALUES ('rate_limit_salt', $1) ON CONFLICT (key) DO NOTHING",
    [randomBytes(32).toString('hex')],
  );
}

async function feedbackSummary(client) {
  const totals = await client.query(`
    SELECT COUNT(*)::integer AS count,
           COALESCE(ROUND(AVG(rating)::numeric, 2), 0)::float AS average
    FROM feedback
  `);
  const counts = await client.query('SELECT rating, COUNT(*)::integer AS count FROM feedback GROUP BY rating');
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const row of counts.rows) distribution[row.rating] = row.count;
  return {
    count: totals.rows[0].count,
    average: totals.rows[0].average,
    distribution,
  };
}

function publicReview(row) {
  return {
    id: Number(row.id),
    name: row.name,
    rating: Number(row.rating),
    comment: row.comment,
    suggestion: row.suggestion,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function withDatabase(callback) {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Missing DATABASE_URL or POSTGRES_URL.');

  const pool = new Pool({ connectionString });
  let client;
  try {
    client = await pool.connect();
    await initializeDatabase(client);
    return await callback(client);
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

async function getFeedback(client, url) {
  const offsetValue = readPageParameter(url.searchParams.get('offset'), 0);
  const limitValue = readPageParameter(url.searchParams.get('limit'), PAGE_SIZE_MAX);
  if (offsetValue === null || limitValue === null || limitValue < 1 || limitValue > PAGE_SIZE_MAX) {
    throw new HttpError(422, 'Use an offset of zero or more and a limit between 1 and 6.');
  }

  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const summary = await feedbackSummary(client);
    const result = await client.query(
      'SELECT id, name, rating, comment, suggestion, created_at FROM feedback ORDER BY id DESC LIMIT $1 OFFSET $2',
      [limitValue, offsetValue],
    );
    await client.query('COMMIT');
    const reviews = result.rows.map(publicReview);
    return {
      summary,
      reviews,
      hasMore: offsetValue + reviews.length < summary.count,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function submitFeedback(client, req, input) {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    throw new HttpError(422, 'Choose a rating from 1 to 5 stars.');
  }
  const name = inputText(input, 'name', 60);
  const comment = inputText(input, 'comment', 1000);
  const suggestion = inputText(input, 'suggestion', 1000);
  const website = inputText(input, 'website', 200);
  if (website !== '') throw new HttpError(422, 'We could not accept this feedback.');

  const forwarded = req.headers['x-forwarded-for'];
  const clientIp = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
    || req.socket?.remoteAddress
    || 'unknown';

  await client.query('BEGIN');
  try {
    const saltResult = await client.query("SELECT value FROM settings WHERE key = 'rate_limit_salt'");
    const clientHash = createHmac('sha256', saltResult.rows[0].value).update(clientIp).digest('hex');

    // Serialize submissions from the same address while checking and recording the limit.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [clientHash]);
    await client.query("DELETE FROM rate_limit_events WHERE created_at <= NOW() - INTERVAL '10 minutes'");
    const recent = await client.query(
      "SELECT COUNT(*)::integer AS count FROM rate_limit_events WHERE client_hash = $1 AND created_at > NOW() - INTERVAL '10 minutes'",
      [clientHash],
    );
    if (recent.rows[0].count >= RATE_LIMIT_COUNT) {
      await client.query('ROLLBACK');
      return { limited: true };
    }

    const inserted = await client.query(
      'INSERT INTO feedback (name, rating, comment, suggestion) VALUES ($1, $2, $3, $4) RETURNING id, name, rating, comment, suggestion, created_at',
      [name, input.rating, comment, suggestion],
    );
    const review = publicReview(inserted.rows[0]);
    await client.query('INSERT INTO rate_limit_events (client_hash) VALUES ($1)', [clientHash]);
    const summary = await feedbackSummary(client);
    await client.query('COMMIT');
    return { limited: false, review, summary };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const method = req.method || 'GET';
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return respond(res, 405, { error: 'This request method is not supported.' });
  }

  try {
    const url = new URL(req.url || '/api/feedback', 'https://vercel.local');
    if (method === 'GET') {
      const payload = await withDatabase((client) => getFeedback(client, url));
      return respond(res, 200, payload);
    }

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') throw new HttpError(415, 'Send feedback as application/json.');
    if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      throw new HttpError(403, 'Please submit feedback from this website.');
    }
    const input = await requestBody(req);
    const result = await withDatabase((client) => submitFeedback(client, req, input));
    if (result.limited) {
      res.setHeader('Retry-After', String(RATE_LIMIT_WINDOW_SECONDS));
      return respond(res, 429, { error: 'You have sent several ratings recently. Please try again in 10 minutes.' });
    }
    return respond(res, 201, { review: result.review, summary: result.summary });
  } catch (error) {
    if (error instanceof HttpError) return respond(res, error.status, { error: error.message });
    console.error('Vercel feedback API error:', error);
    return respond(res, 503, { error: 'Feedback is temporarily unavailable. Please try again later.' });
  }
}
