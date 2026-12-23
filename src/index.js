import readline from 'node:readline';
import { api } from './api.js';
import { analyzeBookingComment } from './ai.js';
import { AI_API_KEY, AI_MODEL, AI_PROVIDER, POLL_INTERVAL_MS } from './config.js';
import { HotelState } from './hotelState.js';
import { HotelManager } from './manager.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function syncRoomsAndBookings(state, manager) {
  const [roomsRes, bookingsRes] = await Promise.all([api.getRooms(), api.getBookings()]);
  if (roomsRes?.hotel_time) state.hotelTime = roomsRes.hotel_time;
  const roomsList = Array.isArray(roomsRes) ? roomsRes : roomsRes?.rooms || [];
  state.updateRooms(roomsList);

  const bookingsList = Array.isArray(bookingsRes) ? bookingsRes : bookingsRes?.bookings || [];
  state.mergeBookingsSnapshot(bookingsList);

  for (const b of state.bookings.values()) {
    if (b.comment && !b._prefs) {
      b._prefs = await analyzeBookingComment(b.comment, b);
    }
  }
  manager.log(`Synced ${roomsList.length} rooms and ${bookingsList.length} bookings.`);
}

async function drainEvents(state, manager) {
  while (true) {
    const res = await api.getEvents(state.lastEventId);
    if (res?.hotel_time) state.hotelTime = res.hotel_time;

    const events = Array.isArray(res) ? res : res?.events || [];
    for (const ev of events) {
      await manager.handleEvent(ev);
    }

    const next = res?.next;
    if (next != null && next !== state.lastEventId && events.length > 0) {
      state.lastEventId = next;
    } else {
      break;
    }

    if (events.length < 50) break;
  }
}

function setupInteractiveCLI(state, manager) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '',
  });

  console.log(
    'Interactive commands available: status | rooms | bookings | assign <id> <room> | clean <room> | repair <room> | avoid <room> | unavoid <room>'
  );

  rl.on('line', async (line) => {
    const parts = line.trim().split(/\s+/);
    const cmd = (parts[0] || '').toLowerCase();
    if (!cmd) return;

    try {
      if (cmd === 'status') {
        console.log(JSON.stringify(state.getSummary(), null, 2));
      } else if (cmd === 'rooms') {
        const list = Array.from(state.rooms.values()).sort((a, b) => a.room - b.room);
        console.table(
          list.map((r) => ({
            room: r.room,
            floor: r.floor,
            type: r.type,
            occupied_by: r.occupied_by || '-',
            clean: r.clean,
            cleaner_inside: r.cleaner_inside,
            avoid: state.avoidRooms.has(r.room),
          }))
        );
      } else if (cmd === 'bookings') {
        const list = Array.from(state.bookings.values()).filter(
          (b) => b.status !== 'cancelled' && b.status !== 'checked_out'
        );
        console.table(
          list.map((b) => ({
            id: b.booking_id,
            guest: b.guest,
            type: b.room_type,
            step_free: Boolean(b.step_free),
            status: b.status,
            room: b.room || '-',
            comment: (b.comment || '').slice(0, 40),
          }))
        );
      } else if (cmd === 'assign' && parts[1] && parts[2]) {
        const res = await api.assignRoom(parts[1], Number(parts[2]));
        console.log('Manual assign result:', res);
      } else if (cmd === 'clean' && parts[1]) {
        const res = await api.cleanRoom(Number(parts[1]));
        console.log('Manual clean result:', res);
      } else if (cmd === 'repair' && parts[1]) {
        const res = await api.repairRoom(Number(parts[1]));
        console.log('Manual repair result:', res);
      } else if (cmd === 'avoid' && parts[1]) {
        state.avoidRooms.add(Number(parts[1]));
        console.log(`Room ${parts[1]} marked as avoid.`);
      } else if (cmd === 'unavoid' && parts[1]) {
        state.avoidRooms.delete(Number(parts[1]));
        console.log(`Room ${parts[1]} unmarked from avoid.`);
      } else {
        console.log('Unknown command.');
      }
    } catch (err) {
      console.error('Command error:', err.message);
    }
  });
}

async function main() {
  const state = new HotelState();
  const manager = new HotelManager(state);

  manager.log(
    `Starting Hotel Manager Bot (AI: ${AI_API_KEY ? `${AI_PROVIDER}/${AI_MODEL}` : 'FALLBACK MODE'})`
  );
  setupInteractiveCLI(state, manager);

  const statusRes = await api.getStatus();
  if (statusRes?.hotel_time) state.hotelTime = statusRes.hotel_time;
  state.finished = Boolean(statusRes?.finished);
  manager.log(`Initial status: ${JSON.stringify(statusRes)}`);

  await syncRoomsAndBookings(state, manager);
  await drainEvents(state, manager);
  await manager.ensureArrivedGuestsHaveRooms();
  await manager.processCleaningQueue();
  await manager.processRepairQueue();

  let tick = 0;
  while (!state.finished) {
    await sleep(POLL_INTERVAL_MS);
    tick++;

    try {
      await drainEvents(state, manager);

      if (tick % 4 === 0) {
        const roomsRes = await api.getRooms();
        if (roomsRes?.hotel_time) state.hotelTime = roomsRes.hotel_time;
        const roomsList = Array.isArray(roomsRes) ? roomsRes : roomsRes?.rooms || [];
        state.updateRooms(roomsList);
      }

      if (tick % 6 === 0) {
        const st = await api.getStatus();
        if (st?.hotel_time) state.hotelTime = st.hotel_time;
        state.finished = Boolean(st?.finished);
        if (state.finished) {
          manager.log('Hotel day has FINISHED! Stopping loop.');
          break;
        }
      }

      if (tick % 5 === 0) {
        const bookingsRes = await api.getBookings();
        const bookingsList = Array.isArray(bookingsRes) ? bookingsRes : bookingsRes?.bookings || [];
        state.mergeBookingsSnapshot(bookingsList);
        for (const b of state.bookings.values()) {
          if (b.comment && !b._prefs) {
            b._prefs = await analyzeBookingComment(b.comment, b);
          }
        }
      }

      await manager.ensureArrivedGuestsHaveRooms();
      await manager.processCleaningQueue();
      await manager.processRepairQueue();
    } catch (err) {
      if (err.status === 410) {
        manager.log('Hotel day has FINISHED (410). Stopping loop.');
        state.finished = true;
        break;
      }
      manager.log(`Loop error: ${err.message}`, 'ERROR');
    }
  }

  manager.log(`Final summary: ${JSON.stringify(state.getSummary())}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
