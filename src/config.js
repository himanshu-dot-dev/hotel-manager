import 'dotenv/config';

export const HOTEL_API_BASE = (
  process.env.HOTEL_API_BASE || 'https://ai-interview.azzurrohotels.com/api/hotel/v1'
).replace(/\/+$/, '');

export const HOTEL_API_KEY = process.env.HOTEL_API_KEY || '';
export const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

export const ROOM_TYPE_RANK = {
  single: 1,
  double: 2,
  family: 3,
};

export const VALID_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
];

export const MAX_CLEANERS = 2;
export const MAX_REPAIR_WORKERS = 1;
export const POLL_INTERVAL_MS = 1500;
