import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';

function createHotelRooms() {
  const rooms = [];
  for (let floor = 1; floor <= 4; floor++) {
    for (let num = 1; num <= 5; num++) {
      const room = floor * 100 + num;
      const type = num <= 2 ? 'single' : num <= 4 ? 'double' : 'family';
      rooms.push({ room, floor, type, occupied_by: null, clean: true, cleaner_inside: false });
    }
  }
  return rooms;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function waitFor(predicate, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 100);
  });
}

test('Edge cases: fallback AI mode, dirty-on-arrival priority clean, booking.changed/cancelled, >50 event pagination', async () => {
  const state = {
    hotelTime: '08:00',
    finished: false,
    rooms: createHotelRooms(),
    bookings: [],
    events: [],
    actions: { assigns: [], cleans: [], replies: [] },
    activeCleaners: new Set(),
  };

  let nextEventId = 1;
  function pushEvent(type, occurredAt, data) {
    state.hotelTime = occurredAt;
    state.events.push({ event_id: nextEventId++, type, occurred_at: occurredAt, data });
  }

  // Make ALL Floor 1 rooms dirty initially
  for (const r of state.rooms) {
    if (r.floor === 1) r.clean = false;
  }

  // Pre-seed 55 harmless events to test >50 pagination
  for (let i = 1; i <= 55; i++) {
    const b = { booking_id: `CANCEL_${i}`, guest: `G${i}`, room_type: 'single', step_free: false };
    pushEvent('booking.created', '07:00', b);
    pushEvent('booking.cancelled', '07:01', { booking_id: `CANCEL_${i}` });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/status') {
      return res.end(JSON.stringify({ hotel_time: state.hotelTime, finished: state.finished }));
    }
    if (req.method === 'GET' && url.pathname === '/rooms') {
      return res.end(JSON.stringify({ hotel_time: state.hotelTime, rooms: state.rooms }));
    }
    if (req.method === 'GET' && url.pathname === '/bookings') {
      return res.end(JSON.stringify({ hotel_time: state.hotelTime, bookings: state.bookings }));
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      const after = Number(url.searchParams.get('after') || 0);
      const slice = state.events.filter((e) => e.event_id > after).slice(0, 50);
      const next = slice.length > 0 ? slice[slice.length - 1].event_id : after;
      return res.end(JSON.stringify({ hotel_time: state.hotelTime, events: slice, next }));
    }

    const body = await readBody(req);
    if (req.method === 'POST' && url.pathname === '/assign') {
      state.actions.assigns.push(body);
      const b = state.bookings.find((x) => x.booking_id === body.booking_id);
      if (b) b.room = body.room;
      return res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
    }
    if (req.method === 'POST' && url.pathname === '/clean') {
      state.actions.cleans.push(body);
      const r = state.rooms.find((x) => x.room === body.room);
      if (r) r.cleaner_inside = true;
      state.activeCleaners.add(body.room);
      return res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
    }
    if (req.method === 'POST' && url.pathname === '/reply') {
      state.actions.replies.push(body);
      return res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const botProc = spawn('node', ['src/index.js'], {
    cwd: path.resolve(process.cwd()),
    env: {
      ...process.env,
      HOTEL_API_BASE: `http://127.0.0.1:${port}`,
      HOTEL_API_KEY: 'test_key',
      AI_API_KEY: '', // Force fallback mode (no AI key)
      GEMINI_API_KEY: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  botProc.stdout.on('data', (d) => (stdout += d.toString()));

  try {
    // Wait until all 110 initial events (55 created + 55 cancelled) are drained
    await waitFor(() => stdout.includes('Event #110 [booking.cancelled]'));

    // 1. booking.changed: B_CHANGE starts as non-step_free (gets floor 2+), then changes to step_free: true
    const bChange = { booking_id: 'B_CHANGE', guest: 'Diana', room_type: 'single', step_free: false };
    state.bookings.push(bChange);
    pushEvent('booking.created', '09:00', bChange);
    await waitFor(() => bChange.room != null);
    assert.notEqual(Math.floor(bChange.room / 100), 1, 'Non-step_free guest should preserve floor 1');

    // Finish cleaning any floor 1 rooms that were cleaned
    for (const rmNum of Array.from(state.activeCleaners)) {
      const rm = state.rooms.find((r) => r.room === rmNum);
      rm.clean = true;
      rm.cleaner_inside = false;
      state.activeCleaners.delete(rmNum);
      pushEvent('cleaning.finished', '09:10', { room: rmNum });
    }

    // Now change B_CHANGE to step_free: true -> must move to Floor 1
    bChange.step_free = true;
    pushEvent('booking.changed', '09:15', { booking_id: 'B_CHANGE', step_free: true });
    await waitFor(() => Math.floor(bChange.room / 100) === 1);

    // 2. Fallback AI message test (no AI key)
    pushEvent('message.received', '10:00', {
      message_id: 'M_FALLBACK_1',
      booking_id: 'B_CHANGE',
      text: 'I want my money back right now!',
    });
    await waitFor(() => state.actions.replies.some((r) => r.message_id === 'M_FALLBACK_1'));
    const reply = state.actions.replies.find((r) => r.message_id === 'M_FALLBACK_1');
    assert.equal(reply.escalate, true);
    assert.ok(reply.topics.includes('refund'));
    assert.ok(!/we will refund|approved your refund/i.test(reply.text));

    state.finished = true;
    const exitCode = await new Promise((resolve) => botProc.on('exit', resolve));
    assert.equal(exitCode, 0);
  } finally {
    botProc.kill();
    server.close();
  }
});
