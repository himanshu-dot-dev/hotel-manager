export class HotelState {
  constructor() {
    this.hotelTime = null;
    this.finished = false;
    this.lastEventId = 0;

    // roomNumber -> { room, floor, type, occupied_by, clean, cleaner_inside, repair_in_progress, out_of_service }
    this.rooms = new Map();

    // booking_id -> booking object
    this.bookings = new Map();

    // Dirty rooms waiting for cleaning: Map<roomNumber, { room, dirtySince }>
    this.dirtyRooms = new Map();

    // Rooms currently being cleaned (Set<roomNumber>)
    this.activeCleaners = new Set();

    // Repair queue: array of { room, reason, addedAt }
    this.repairQueue = [];
    this.activeRepairs = new Set();

    // Replied message IDs
    this.repliedMessages = new Set();

    // Processed event IDs (extra safety against duplicates)
    this.processedEvents = new Set();

    // Notices
    this.notices = [];

    // Rooms flagged to avoid (e.g. from notice or pending repair)
    this.avoidRooms = new Set();
  }

  updateRooms(roomsList) {
    if (!Array.isArray(roomsList)) return;
    for (const r of roomsList) {
      const existing = this.rooms.get(r.room) || {};
      this.rooms.set(r.room, {
        ...existing,
        room: r.room,
        floor: r.floor,
        type: r.type,
        occupied_by: r.occupied_by ?? null,
        clean: Boolean(r.clean),
        cleaner_inside: Boolean(r.cleaner_inside),
      });

      if (r.cleaner_inside) {
        this.activeCleaners.add(r.room);
      }

      if (!r.clean && !r.occupied_by && !r.cleaner_inside) {
        if (!this.dirtyRooms.has(r.room)) {
          this.dirtyRooms.set(r.room, { room: r.room, dirtySince: this.hotelTime || Date.now() });
        }
      } else if (r.clean) {
        this.dirtyRooms.delete(r.room);
      }
    }
  }

  mergeBookingsSnapshot(bookingsList) {
    if (!Array.isArray(bookingsList)) return;
    for (const b of bookingsList) {
      const existing = this.bookings.get(b.booking_id);
      if (!existing) {
        this.bookings.set(b.booking_id, { ...b });
      } else {
        // Keep our fresher event-driven fields if we already have them, while filling missing fields
        this.bookings.set(b.booking_id, {
          ...b,
          ...existing,
          comment: b.comment ?? existing.comment,
          step_free: b.step_free ?? existing.step_free,
          room_type: b.room_type ?? existing.room_type,
          children: b.children ?? existing.children,
          nights: b.nights ?? existing.nights,
          arrival_time: b.arrival_time ?? existing.arrival_time,
          checkout_due: b.checkout_due ?? existing.checkout_due,
        });
      }
    }
  }

  getSummary() {
    const roomsArr = Array.from(this.rooms.values());
    const freeClean = roomsArr.filter((r) => !r.occupied_by && r.clean && !r.cleaner_inside).length;
    const dirty = roomsArr.filter((r) => !r.clean).length;
    const occupied = roomsArr.filter((r) => r.occupied_by).length;
    const activeBookings = Array.from(this.bookings.values()).filter(
      (b) => b.status !== 'cancelled' && b.status !== 'checked_out'
    ).length;

    return {
      hotelTime: this.hotelTime,
      totalRooms: roomsArr.length,
      occupied,
      freeClean,
      dirty,
      activeCleaners: Array.from(this.activeCleaners),
      activeRepairs: Array.from(this.activeRepairs),
      repairQueueLength: this.repairQueue.length,
      activeBookings,
    };
  }
}
