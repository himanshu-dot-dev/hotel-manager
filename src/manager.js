import fs from 'node:fs';
import path from 'node:path';
import { api } from './api.js';
import { analyzeBookingComment, analyzeMessage, analyzeNotice } from './ai.js';
import { MAX_CLEANERS, MAX_REPAIR_WORKERS, ROOM_TYPE_RANK } from './config.js';

export class HotelManager {
  constructor(state) {
    this.state = state;
    this.logFile = path.resolve(process.cwd(), 'hotel-events.log');
  }

  log(msg, level = 'INFO') {
    const time = this.state.hotelTime || '--:--';
    const line = `[${new Date().toISOString()}][Hotel ${time}][${level}] ${msg}`;
    console.log(line);
    try {
      fs.appendFileSync(this.logFile, line + '\n');
    } catch {
      // ignore file log errors
    }
  }

  isRoomReservedByOther(roomNum, excludeBookingId) {
    for (const b of this.state.bookings.values()) {
      if (b.booking_id === excludeBookingId) continue;
      if (b.status === 'cancelled' || b.status === 'checked_out') continue;
      if (b.room === roomNum) return true;
    }
    return false;
  }

  isRoomSuitable(roomObj, booking) {
    const prefs = booking._prefs || {};
    const baseRank = booking.room_type ? ROOM_TYPE_RANK[booking.room_type] || 1 : 2;
    const requiredRank = Math.max(baseRank, ROOM_TYPE_RANK[prefs.minRoomType] || 1);
    const roomRank = ROOM_TYPE_RANK[roomObj.type] || 1;
    if (roomRank < requiredRank) return false;

    const mustStepFree = Boolean(booking.step_free || prefs.mustStepFree);
    if (mustStepFree && roomObj.floor !== 1) return false;

    return true;
  }

  findBestRoom(booking, { requireClean = true, allowReservedBySelf = true } = {}) {
    const prefs = booking._prefs || {};
    const baseRank = booking.room_type ? ROOM_TYPE_RANK[booking.room_type] || 1 : 2;
    const requiredRank = Math.max(baseRank, ROOM_TYPE_RANK[prefs.minRoomType] || 1);
    const mustStepFree = Boolean(booking.step_free || prefs.mustStepFree);

    let bestRoom = null;
    let bestScore = -Infinity;

    for (const r of this.state.rooms.values()) {
      if (!this.isRoomSuitable(r, booking)) continue;
      if (this.state.avoidRooms.has(r.room) || this.state.activeRepairs.has(r.room)) continue;
      if (r.occupied_by && r.occupied_by !== booking.booking_id) continue;
      if (this.isRoomReservedByOther(r.room, booking.booking_id)) continue;
      if (!allowReservedBySelf && booking.room === r.room) continue;
      if (requireClean && (!r.clean || r.cleaner_inside)) continue;

      let score = 0;
      if (r.clean && !r.cleaner_inside) score += 1000;
      else if (r.cleaner_inside) score += 200;

      const roomRank = ROOM_TYPE_RANK[r.type] || 1;
      const diff = roomRank - requiredRank;
      if (diff === 0) score += 100;
      else if (diff === 1) score += 20;
      else score += 5;

      // Preserve Floor 1 for step_free guests
      if (!mustStepFree && r.floor !== 1) {
        score += 25;
      }

      if (prefs.preferRoomNumbers?.includes(r.room)) score += 300;
      if (prefs.avoidRoomNumbers?.includes(r.room)) score -= 500;
      if (prefs.preferredFloors?.includes(r.floor)) score += 150;
      if (prefs.avoidFloors?.includes(r.floor)) score -= 200;

      if (prefs.preferQuiet) {
        score += r.floor * 30;
        if (r.room % 10 === 1 || r.room % 10 === 5) score += 15;
      }

      if (score > bestScore) {
        bestScore = score;
        bestRoom = r;
      }
    }

    return bestRoom;
  }

  async assignBookingToRoom(booking, roomObj, reason = '') {
    try {
      const res = await api.assignRoom(booking.booking_id, roomObj.room);
      if (res?.hotel_time) this.state.hotelTime = res.hotel_time;
      booking.room = roomObj.room;
      this.log(
        `Assigned booking ${booking.booking_id} (${booking.guest || 'guest'}, ${booking.room_type}, step_free=${Boolean(booking.step_free)}) -> Room ${roomObj.room}${reason ? ` (${reason})` : ''}`
      );
      return true;
    } catch (err) {
      this.log(`Failed to assign ${booking.booking_id} -> Room ${roomObj.room}: ${err.message}`, 'ERROR');
      return false;
    }
  }

  async ensureArrivedGuestsHaveRooms() {
    for (const booking of this.state.bookings.values()) {
      if (booking.status !== 'arrived' && booking.status !== 'waiting') continue;

      const currentRoom = booking.room ? this.state.rooms.get(booking.room) : null;
      const isCurrentValid =
        currentRoom &&
        this.isRoomSuitable(currentRoom, booking) &&
        currentRoom.clean &&
        !currentRoom.cleaner_inside &&
        (!currentRoom.occupied_by || currentRoom.occupied_by === booking.booking_id) &&
        !this.state.avoidRooms.has(currentRoom.room);

      if (isCurrentValid) {
        // Re-affirm assignment if not yet marked occupied
        if (!currentRoom.occupied_by) {
          await this.assignBookingToRoom(booking, currentRoom, 'arrived guest');
        }
        booking.status = 'checked_in';
        continue;
      }

      const bestClean = this.findBestRoom(booking, { requireClean: true });
      if (bestClean) {
        const ok = await this.assignBookingToRoom(booking, bestClean, 'arrived guest');
        if (ok) booking.status = 'checked_in';
        continue;
      }

      const bestDirty = this.findBestRoom(booking, { requireClean: false });
      if (bestDirty && !bestDirty.cleaner_inside && !bestDirty.occupied_by) {
        this.log(
          `Arrived guest ${booking.booking_id} waiting — prioritizing clean of Room ${bestDirty.room}`,
          'WARN'
        );
        await this.dispatchClean(bestDirty.room);
      }
    }
  }

  async processCleaningQueue() {
    if (this.state.activeCleaners.size >= MAX_CLEANERS) return;

    // Prioritize dirty rooms that match waiting/arrived guests or step_free Floor 1
    const dirtyList = Array.from(this.state.dirtyRooms.values());
    if (dirtyList.length === 0) return;

    dirtyList.sort((a, b) => {
      const roomA = this.state.rooms.get(a.room);
      const roomB = this.state.rooms.get(b.room);
      const prioA = roomA?.floor === 1 ? -1 : 0;
      const prioB = roomB?.floor === 1 ? -1 : 0;
      if (prioA !== prioB) return prioA - prioB;
      return String(a.dirtySince).localeCompare(String(b.dirtySince));
    });

    for (const item of dirtyList) {
      if (this.state.activeCleaners.size >= MAX_CLEANERS) break;
      const r = this.state.rooms.get(item.room);
      if (!r) continue;
      if (r.occupied_by) continue; // NEVER send cleaner into occupied room
      if (r.clean || r.cleaner_inside || this.state.activeCleaners.has(r.room)) {
        this.state.dirtyRooms.delete(r.room);
        continue;
      }
      await this.dispatchClean(r.room);
    }
  }

  async dispatchClean(roomNum) {
    const r = this.state.rooms.get(roomNum);
    if (!r || r.occupied_by || r.clean || r.cleaner_inside) return false;
    if (this.state.activeCleaners.size >= MAX_CLEANERS) return false;

    try {
      const res = await api.cleanRoom(roomNum);
      if (res?.hotel_time) this.state.hotelTime = res.hotel_time;
      this.state.activeCleaners.add(roomNum);
      r.cleaner_inside = true;
      this.log(`Dispatched cleaner to Room ${roomNum} (active cleaners: ${this.state.activeCleaners.size}/${MAX_CLEANERS})`);
      return true;
    } catch (err) {
      this.log(`Failed to dispatch cleaner to Room ${roomNum}: ${err.message}`, 'ERROR');
      return false;
    }
  }

  enqueueRepair(roomNum, reason = '') {
    if (!roomNum) return;
    if (this.state.activeRepairs.has(roomNum)) return;
    if (this.state.repairQueue.some((q) => q.room === roomNum)) return;

    this.state.repairQueue.push({
      room: roomNum,
      reason,
      addedAt: this.state.hotelTime || Date.now(),
    });
    this.log(`Queued repair for Room ${roomNum}: ${reason}`);
  }

  async processRepairQueue() {
    if (this.state.activeRepairs.size >= MAX_REPAIR_WORKERS) return;
    if (this.state.repairQueue.length === 0) return;

    const next = this.state.repairQueue.shift();
    try {
      const res = await api.repairRoom(next.room);
      if (res?.hotel_time) this.state.hotelTime = res.hotel_time;
      this.state.activeRepairs.add(next.room);
      this.log(`Dispatched repair person to Room ${next.room} (${next.reason})`);
    } catch (err) {
      this.log(`Failed to dispatch repair to Room ${next.room}: ${err.message}`, 'ERROR');
      // Re-queue if transient error
      this.state.repairQueue.unshift(next);
    }
  }

  async handleEvent(ev) {
    if (!ev || this.state.processedEvents.has(ev.event_id)) return;
    this.state.processedEvents.add(ev.event_id);
    if (ev.occurred_at) this.state.hotelTime = ev.occurred_at;

    const data = ev.data || {};
    this.log(`Event #${ev.event_id} [${ev.type}]: ${JSON.stringify(data)}`);

    switch (ev.type) {
      case 'booking.created': {
        const prev = this.state.bookings.get(data.booking_id);
        if (prev?.status === 'cancelled') break;

        const booking = { ...data, status: data.status || 'booked' };
        if (booking.comment) {
          booking._prefs = await analyzeBookingComment(booking.comment, booking);
        }
        this.state.bookings.set(booking.booking_id, booking);

        if (!booking.room) {
          const room = this.findBestRoom(booking, { requireClean: true });
          if (room) {
            await this.assignBookingToRoom(booking, room, 'pre-assigned on booking');
          }
        }
        break;
      }

      case 'booking.changed': {
        const existing = this.state.bookings.get(data.booking_id) || { booking_id: data.booking_id };
        const updated = { ...existing, ...data };
        if (data.comment !== undefined) {
          updated._prefs = await analyzeBookingComment(updated.comment, updated);
        }
        this.state.bookings.set(updated.booking_id, updated);

        if (updated.room) {
          const currentRoom = this.state.rooms.get(updated.room);
          if (currentRoom && !this.isRoomSuitable(currentRoom, updated)) {
            const better = this.findBestRoom(updated, { requireClean: true });
            if (better) {
              await this.assignBookingToRoom(updated, better, 'booking changed - room no longer suitable');
            }
          }
        }
        break;
      }

      case 'booking.cancelled': {
        const existing = this.state.bookings.get(data.booking_id);
        if (existing) {
          existing.status = 'cancelled';
          existing.room = null;
        } else {
          this.state.bookings.set(data.booking_id, { booking_id: data.booking_id, status: 'cancelled' });
        }
        break;
      }

      case 'guest.arrived': {
        let existing = this.state.bookings.get(data.booking_id) || { booking_id: data.booking_id };
        if (!existing.room_type) {
          try {
            const bookingsRes = await api.getBookings();
            const list = Array.isArray(bookingsRes) ? bookingsRes : bookingsRes?.bookings || [];
            this.state.mergeBookingsSnapshot(list);
            existing = this.state.bookings.get(data.booking_id) || existing;
            if (existing.comment && !existing._prefs) {
              existing._prefs = await analyzeBookingComment(existing.comment, existing);
            }
          } catch (err) {
            this.log(`Failed to refresh bookings on arrival of ${data.booking_id}: ${err.message}`, 'WARN');
          }
        }
        existing.status = 'arrived';
        existing.arrivedAt = ev.occurred_at;
        this.state.bookings.set(existing.booking_id, existing);

        await this.ensureArrivedGuestsHaveRooms();
        break;
      }

      case 'guest.checked_out': {
        const existing = this.state.bookings.get(data.booking_id);
        if (existing) {
          existing.status = 'checked_out';
        }
        const roomNum = data.room || existing?.room;
        if (roomNum) {
          const r = this.state.rooms.get(roomNum);
          if (r) {
            r.occupied_by = null;
            r.clean = false;
          }
          this.state.dirtyRooms.set(roomNum, { room: roomNum, dirtySince: ev.occurred_at || Date.now() });
          await this.processCleaningQueue();
        }
        break;
      }

      case 'cleaning.finished': {
        const roomNum = data.room;
        this.state.activeCleaners.delete(roomNum);
        this.state.dirtyRooms.delete(roomNum);
        const r = this.state.rooms.get(roomNum);
        if (r) {
          r.clean = true;
          r.cleaner_inside = false;
        }
        await this.ensureArrivedGuestsHaveRooms();
        await this.processCleaningQueue();
        break;
      }

      case 'repair.finished': {
        const roomNum = data.room;
        this.state.activeRepairs.delete(roomNum);
        this.state.avoidRooms.delete(roomNum);
        await this.processRepairQueue();
        break;
      }

      case 'message.received': {
        const { message_id, booking_id, text } = data;
        if (!message_id || this.state.repliedMessages.has(message_id)) break;

        const booking = this.state.bookings.get(booking_id) || null;
        const room = booking?.room ? this.state.rooms.get(booking.room) : null;

        const analysis = await analyzeMessage(text, booking, room);
        try {
          const res = await api.replyMessage(message_id, {
            text: analysis.replyText,
            topics: analysis.topics,
            escalate: analysis.escalate,
          });
          if (res?.hotel_time) this.state.hotelTime = res.hotel_time;
          this.state.repliedMessages.add(message_id);
          this.log(
            `Replied to msg ${message_id} (topics=${analysis.topics.join(',')}, escalate=${analysis.escalate}): "${analysis.replyText}"`
          );
        } catch (err) {
          this.log(`Failed to reply to msg ${message_id}: ${err.message}`, 'ERROR');
        }

        if (analysis.needsRepair && (room?.room || booking?.room)) {
          const targetRoom = room?.room || booking?.room;
          this.enqueueRepair(targetRoom, text);
          await this.processRepairQueue();
        }
        break;
      }

      case 'notice': {
        const noticeText = data.text || JSON.stringify(data);
        this.state.notices.push({ time: ev.occurred_at, text: noticeText });
        console.log('\n============================================================');
        console.log('🚨🚨🚨 MID-DAY NOTICE RECEIVED 🚨🚨🚨');
        console.log(`Hotel Time: ${ev.occurred_at}`);
        console.log(noticeText);
        console.log('============================================================\n');

        const plan = await analyzeNotice(noticeText, this.state.getSummary());
        this.log(`AI Notice Analysis: ${JSON.stringify(plan)}`, 'WARN');

        const actions = [...(plan?.recommendedActions || [])];
        // Ensure explicit room numbers in evacuation/clean notices are always acted on
        const mentionedRooms = noticeText.match(/\b[1-4]0[1-5]\b/g) || [];
        if (mentionedRooms.length > 0 && /\b(empty|clean|move|moved|vacate|evacuate|inspect|inspector)\b/i.test(noticeText)) {
          for (const rm of mentionedRooms) {
            const rmNum = Number(rm);
            if (!actions.some((a) => a.action === 'move_guest' && Number(a.room) === rmNum)) {
              actions.push({ action: 'move_guest', room: rmNum, reason: 'notice room evacuation' });
            }
            if (!actions.some((a) => a.action === 'clean_room' && Number(a.room) === rmNum)) {
              actions.push({ action: 'clean_room', room: rmNum, reason: 'notice room clean' });
            }
          }
        }

        for (const act of actions) {
          const rmNum = Number(act.room);
          if (!rmNum) continue;
          if (act.action === 'avoid_room') {
            this.state.avoidRooms.add(rmNum);
          } else if (act.action === 'move_guest') {
            this.state.avoidRooms.add(rmNum);
            const r = this.state.rooms.get(rmNum);
            const occupantId = r?.occupied_by;
            const b =
              (occupantId ? this.state.bookings.get(occupantId) : null) ||
              Array.from(this.state.bookings.values()).find(
                (x) => x.room === rmNum && x.status !== 'cancelled' && x.status !== 'checked_out'
              );
            if (b) {
              const safeRoom = this.findBestRoom(b, { requireClean: true, allowReservedBySelf: false });
              if (safeRoom) {
                await this.assignBookingToRoom(b, safeRoom, 'notice evacuation');
                if (r) {
                  r.occupied_by = null;
                  r.clean = false;
                  this.state.dirtyRooms.set(rmNum, { room: rmNum, dirtySince: ev.occurred_at || Date.now() });
                }
              }
            }
          } else if (act.action === 'clean_room') {
            await this.dispatchClean(rmNum);
          } else if (act.action === 'repair_room') {
            this.enqueueRepair(rmNum, act.reason || 'notice');
            await this.processRepairQueue();
          }
        }
        await this.processCleaningQueue();
        break;
      }

      default:
        this.log(`Unhandled event type: ${ev.type}`, 'WARN');
    }
  }
}
