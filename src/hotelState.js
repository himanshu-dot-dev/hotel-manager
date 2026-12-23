export class HotelState {
  constructor() {
    this.hotelTime = null;
    this.finished = false;
    this.lastEventId = 0;
    this.rooms = new Map();
    this.bookings = new Map();
    this.dirtyRooms = new Map();
    this.activeCleaners = new Set();
    this.repairQueue = [];
    this.activeRepairs = new Set();
    this.repliedMessages = new Set();
    this.processedEvents = new Set();
    this.notices = [];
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
        this.bookings.set(b.booking_id, {
          ...existing,
          ...b,
          status:
            existing.status === 'arrived' ||
            existing.status === 'checked_in' ||
            existing.status === 'cancelled' ||
            existing.status === 'checked_out'
              ? existing.status
              : b.status,
          room: existing.room ?? b.room,
          _prefs: existing._prefs,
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
