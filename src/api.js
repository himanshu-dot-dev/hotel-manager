import { HOTEL_API_BASE, HOTEL_API_KEY } from './config.js';

const MIN_REQUEST_INTERVAL_MS = 230; // ~4.3 req/s, safely under the 5 req/s limit
let lastRequestTime = 0;
let queue = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rateLimitedFetch(path, options = {}) {
  if (!HOTEL_API_KEY) {
    throw new Error('HOTEL_API_KEY is not set in .env');
  }

  const execute = async () => {
    const now = Date.now();
    const wait = lastRequestTime + MIN_REQUEST_INTERVAL_MS - now;
    if (wait > 0) {
      await sleep(wait);
    }
    lastRequestTime = Date.now();

    const url = `${HOTEL_API_BASE}${path}`;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(url, {
          ...options,
          headers: {
            Authorization: `Bearer ${HOTEL_API_KEY}`,
            'Content-Type': 'application/json',
            ...(options.headers || {}),
          },
        });

        const text = await res.text();
        let data;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { raw: text };
        }

        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxAttempts) {
            const backoff = 400 * attempt;
            await sleep(backoff);
            lastRequestTime = Date.now();
            continue;
          }
        }

        if (!res.ok) {
          const err = new Error(
            `API ${options.method || 'GET'} ${path} failed (${res.status}): ${JSON.stringify(data)}`
          );
          err.status = res.status;
          err.data = data;
          throw err;
        }

        return data;
      } catch (err) {
        if (attempt === maxAttempts || err.status) {
          throw err;
        }
        await sleep(400 * attempt);
      }
    }
  };

  // Serialize requests through a promise chain to guarantee strict rate limit compliance
  const result = queue.then(execute, execute);
  queue = result.catch(() => {});
  return result;
}

export const api = {
  getStatus: () => rateLimitedFetch('/status'),
  getRooms: () => rateLimitedFetch('/rooms'),
  getBookings: () => rateLimitedFetch('/bookings'),
  getEvents: (after = 0) => rateLimitedFetch(`/events?after=${encodeURIComponent(after)}`),

  assignRoom: (bookingId, room) =>
    rateLimitedFetch('/assign', {
      method: 'POST',
      body: JSON.stringify({ booking_id: bookingId, room }),
    }),

  cleanRoom: (room) =>
    rateLimitedFetch('/clean', {
      method: 'POST',
      body: JSON.stringify({ room }),
    }),

  repairRoom: (room) =>
    rateLimitedFetch('/repair', {
      method: 'POST',
      body: JSON.stringify({ room }),
    }),

  replyMessage: (messageId, { text, topics, escalate }) =>
    rateLimitedFetch('/reply', {
      method: 'POST',
      body: JSON.stringify({
        message_id: messageId,
        text,
        topics,
        escalate: Boolean(escalate),
      }),
    }),
};
