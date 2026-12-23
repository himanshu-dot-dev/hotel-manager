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
      rooms.push({
        room,
        floor,
        type,
        occupied_by: null,
        clean: true,
        cleaner_inside: false,
      });
    }
  }
  return rooms;
}

function readBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function startMockAIServer() {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const body = await readBody(req);
    const prompt = body?.messages?.[0]?.content || '';
    let contentObj = {};

    if (prompt.includes('Analyze this booking comment')) {
      const commentLine = prompt.split('\n').find((l) => l.startsWith('Comment:')) || '';
      if (commentLine.includes('top floor') || commentLine.includes('quiet')) {
        contentObj = {
          preferredFloors: [4],
          avoidFloors: null,
          mustStepFree: false,
          minRoomType: null,
          preferQuiet: true,
          preferRoomNumbers: [],
          avoidRoomNumbers: [],
          summary: 'Quiet top floor',
        };
      } else {
        contentObj = {
          preferredFloors: null,
          avoidFloors: null,
          mustStepFree: false,
          minRoomType: null,
          preferQuiet: false,
          preferRoomNumbers: [],
          avoidRoomNumbers: [],
          summary: 'No special prefs',
        };
      }
    } else if (prompt.includes('Analyze this guest message')) {
      const msgLine = prompt.split('\n').find((l) => l.startsWith('Message:')) || '';
      if (msgLine.includes('refund') || msgLine.includes('money back')) {
        contentObj = {
          topics: ['refund'],
          escalate: true,
          needsRepair: false,
          shouldMoveGuest: false,
          replyText: 'I have escalated your refund request to our hotel manager for review.',
        };
      } else if (msgLine.includes('sparks') || msgLine.includes('smoke')) {
        contentObj = {
          topics: ['safety', 'room_problem'],
          escalate: true,
          needsRepair: true,
          shouldMoveGuest: true,
          replyText: 'We are moving you to a safe room immediately and escalating this to management.',
        };
      } else if (msgLine.includes('AC is broken') || msgLine.includes('leaking')) {
        contentObj = {
          topics: ['room_problem'],
          escalate: false,
          needsRepair: true,
          shouldMoveGuest: false,
          replyText: 'We have dispatched our repair technician to fix this right away.',
        };
      } else {
        contentObj = {
          topics: ['late_arrival'],
          escalate: false,
          needsRepair: false,
          shouldMoveGuest: false,
          replyText: 'Noted! Your room will be ready whenever you arrive.',
        };
      }
    } else if (prompt.includes('mid-day notice')) {
      contentObj = {
        deadline: '15:00',
        summary: 'Close floor 3 for maintenance',
        recommendedActions: [
          { action: 'manual_check', room: null, booking_id: null, reason: 'Check notice' },
        ],
      };
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(contentObj) } }],
      })
    );
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function startMockHotelServer() {
  const state = {
    hotelTime: '08:00',
    finished: false,
    rooms: createHotelRooms(),
    bookings: [],
    events: [],
    actions: {
      assigns: [],
      cleans: [],
      repairs: [],
      replies: [],
    },
    violations: [],
    requestTimestamps: [],
    activeCleaners: new Set(),
    activeRepairs: new Set(),
  };

  let nextEventId = 1;
  function pushEvent(type, occurredAt, data) {
    state.hotelTime = occurredAt;
    state.events.push({ event_id: nextEventId++, type, occurred_at: occurredAt, data });
  }

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test_key') {
      res.writeHead(401).end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const now = Date.now();
    state.requestTimestamps.push(now);
    const recent = state.requestTimestamps.filter((t) => now - t < 1000);
    if (recent.length > 5) {
      state.violations.push(`Rate limit exceeded: ${recent.length} reqs in 1s`);
    }

    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hotel_time: state.hotelTime, finished: state.finished }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/rooms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hotel_time: state.hotelTime, rooms: state.rooms }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/bookings') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hotel_time: state.hotelTime, bookings: state.bookings }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const after = Number(url.searchParams.get('after') || 0);
      const slice = state.events.filter((e) => e.event_id > after).slice(0, 50);
      const next = slice.length > 0 ? slice[slice.length - 1].event_id : after;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hotel_time: state.hotelTime, events: slice, next }));
      return;
    }

    const body = await readBody(req);

    if (req.method === 'POST' && url.pathname === '/assign') {
      state.actions.assigns.push(body);
      const booking = state.bookings.find((b) => b.booking_id === body.booking_id);
      const room = state.rooms.find((r) => r.room === body.room);
      if (!room) {
        state.violations.push(`Assigned non-existent room ${body.room}`);
      } else {
        // Clear old room occupancy if moving
        for (const r of state.rooms) {
          if (r.occupied_by === body.booking_id) r.occupied_by = null;
        }
        if (booking) {
          booking.room = body.room;
          if (booking.status === 'arrived' || booking.status === 'checked_in') {
            room.occupied_by = booking.booking_id;
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/clean') {
      state.actions.cleans.push(body);
      const room = state.rooms.find((r) => r.room === body.room);
      if (room?.occupied_by) {
        state.violations.push(`Sent cleaner into occupied room ${body.room}`);
      }
      if (state.activeCleaners.size >= 2) {
        state.violations.push(`Exceeded max 2 cleaners`);
      }
      if (room) {
        room.cleaner_inside = true;
        state.activeCleaners.add(body.room);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/repair') {
      state.actions.repairs.push(body);
      if (state.activeRepairs.size >= 1) {
        state.violations.push(`Exceeded max 1 repair worker`);
      }
      state.activeRepairs.add(body.room);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/reply') {
      state.actions.replies.push(body);
      const dup = state.actions.replies.filter((r) => r.message_id === body.message_id);
      if (dup.length > 1) {
        state.violations.push(`Replied more than once to message ${body.message_id}`);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hotel_time: state.hotelTime }));
      return;
    }

    res.writeHead(404).end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, state, pushEvent });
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

test('End-to-end black-box test of Hotel Manager bot covering all requirements', async () => {
  const aiMock = await startMockAIServer();
  const hotel = await startMockHotelServer();

  // Seed initial state: 1 dirty room (101), 1 booking with step_free, 1 booking with comment
  const room101 = hotel.state.rooms.find((r) => r.room === 101);
  room101.clean = false;

  const botProc = spawn('node', ['src/index.js'], {
    cwd: path.resolve(process.cwd()),
    env: {
      ...process.env,
      HOTEL_API_BASE: `http://127.0.0.1:${hotel.port}`,
      HOTEL_API_KEY: 'test_key',
      AI_PROVIDER: 'openai',
      AI_BASE_URL: `http://127.0.0.1:${aiMock.port}`,
      AI_API_KEY: 'mock_ai_key',
      AI_MODEL: 'mock-model',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  botProc.stdout.on('data', (d) => (stdout += d.toString()));
  botProc.stderr.on('data', (d) => (stderr += d.toString()));

  try {
    // 1. Wait for initial dirty room 101 to be cleaned
    await waitFor(() => hotel.state.actions.cleans.some((c) => c.room === 101));
    // Simulate cleaning.finished for 101
    room101.clean = true;
    room101.cleaner_inside = false;
    hotel.state.activeCleaners.delete(101);
    hotel.pushEvent('cleaning.finished', '08:30', { room: 101 });

    // 2. Booking with step_free=true & single -> must get Floor 1 (101 or 102)
    const b1 = { booking_id: 'B1', guest: 'Alice', room_type: 'single', step_free: true, comment: '' };
    hotel.state.bookings.push(b1);
    hotel.pushEvent('booking.created', '09:00', b1);

    // Booking with comment "quiet top floor" & single -> must get Floor 4 (401 or 402)
    const b2 = {
      booking_id: 'B2',
      guest: 'Bob',
      room_type: 'single',
      step_free: false,
      comment: 'Please give me a quiet top floor room',
    };
    hotel.state.bookings.push(b2);
    hotel.pushEvent('booking.created', '09:05', b2);

    // Family booking -> must get a room ending in 5 (105, 205, 305, 405)
    const b3 = { booking_id: 'B3', guest: 'Carol', room_type: 'family', step_free: false, comment: '' };
    hotel.state.bookings.push(b3);
    hotel.pushEvent('booking.created', '09:10', b3);

    await waitFor(() => b1.room && b2.room && b3.room);
    assert.equal(Math.floor(b1.room / 100), 1, `step_free guest B1 got room ${b1.room}, expected floor 1`);
    assert.equal(Math.floor(b2.room / 100), 4, `top floor guest B2 got room ${b2.room}, expected floor 4`);
    assert.equal(b3.room % 10, 5, `family guest B3 got room ${b3.room}, expected family room ending in 5`);

    // 3. Guests arrive
    b1.status = 'arrived';
    b2.status = 'arrived';
    b3.status = 'arrived';
    hotel.pushEvent('guest.arrived', '10:00', { booking_id: 'B1' });
    hotel.pushEvent('guest.arrived', '10:01', { booking_id: 'B2' });
    hotel.pushEvent('guest.arrived', '10:02', { booking_id: 'B3' });

    await waitFor(() => hotel.state.rooms.find((r) => r.room === b2.room)?.occupied_by === 'B2');

    // 4. Messages: refund, safety (with room move + repair), normal repair, and normal question
    hotel.pushEvent('message.received', '11:00', {
      message_id: 'M1',
      booking_id: 'B1',
      text: 'I want a refund please, my money back!',
    });
    hotel.pushEvent('message.received', '11:05', {
      message_id: 'M2',
      booking_id: 'B2',
      text: 'There are sparks and smoke coming from the outlet!',
    });
    hotel.pushEvent('message.received', '11:10', {
      message_id: 'M3',
      booking_id: 'B3',
      text: 'The AC is broken in our room.',
    });
    hotel.pushEvent('message.received', '11:15', {
      message_id: 'M4',
      booking_id: 'B1',
      text: 'We will arrive a bit late tonight.',
    });

    await waitFor(() => hotel.state.actions.replies.length === 4);

    const r1 = hotel.state.actions.replies.find((r) => r.message_id === 'M1');
    const r2 = hotel.state.actions.replies.find((r) => r.message_id === 'M2');
    const r3 = hotel.state.actions.replies.find((r) => r.message_id === 'M3');
    const r4 = hotel.state.actions.replies.find((r) => r.message_id === 'M4');

    assert.equal(r1.escalate, true);
    assert.ok(r1.topics.includes('refund'));
    assert.equal(r2.escalate, true);
    assert.ok(r2.topics.includes('safety'));
    assert.equal(r3.escalate, false);
    assert.ok(r3.topics.includes('room_problem'));
    assert.equal(r4.escalate, false);

    // B2 should have been moved from the smoking room, and only 1 repair dispatched so far!
    assert.equal(hotel.state.actions.repairs.length, 1);

    // Finish first repair -> second repair should automatically dispatch
    const firstRepairedRoom = hotel.state.actions.repairs[0].room;
    hotel.state.activeRepairs.delete(firstRepairedRoom);
    hotel.pushEvent('repair.finished', '12:00', { room: firstRepairedRoom });

    await waitFor(() => hotel.state.actions.repairs.length === 2);

    // 5. Mid-day notice
    hotel.pushEvent('notice', '13:00', { text: 'Power maintenance on floor 3 by 15:00.' });
    await waitFor(() => stdout.includes('MID-DAY NOTICE RECEIVED'));

    // 6. Mass checkout (3 rooms at once) -> max 2 cleaners at a time!
    for (const b of [b1, b2, b3]) {
      const rm = hotel.state.rooms.find((r) => r.room === b.room);
      rm.occupied_by = null;
      rm.clean = false;
      b.status = 'checked_out';
      hotel.pushEvent('guest.checked_out', '14:00', { booking_id: b.booking_id, room: b.room });
    }

    await waitFor(() => hotel.state.activeCleaners.size === 2);
    // Give it a moment to ensure it does NOT dispatch a 3rd cleaner
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(hotel.state.activeCleaners.size, 2, 'Must not exceed 2 concurrent cleaners');

    // Finish one cleaner -> 3rd room should be picked up
    const finishedRoom = Array.from(hotel.state.activeCleaners)[0];
    const rmObj = hotel.state.rooms.find((r) => r.room === finishedRoom);
    rmObj.clean = true;
    rmObj.cleaner_inside = false;
    hotel.state.activeCleaners.delete(finishedRoom);
    hotel.pushEvent('cleaning.finished', '14:30', { room: finishedRoom });

    await waitFor(() => hotel.state.actions.cleans.length >= 4); // 101 + 3 checkouts

    // 7. Interactive CLI check
    botProc.stdin.write('status\n');
    await waitFor(() => stdout.includes('"totalRooms": 20'));

    // 8. Finish the day cleanly
    hotel.state.finished = true;
    const exitCode = await new Promise((resolve) => botProc.on('exit', resolve));
    assert.equal(exitCode, 0, `Expected clean exit 0, got ${exitCode}. stderr: ${stderr}`);
    assert.deepEqual(hotel.state.violations, [], `Rule violations detected: ${hotel.state.violations.join('; ')}`);
  } finally {
    botProc.kill();
    hotel.server.close();
    aiMock.server.close();
  }
});
