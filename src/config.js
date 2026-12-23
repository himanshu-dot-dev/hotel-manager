import 'dotenv/config';

export const HOTEL_API_BASE = (
  process.env.HOTEL_API_BASE || 'https://ai-interview.azzurrohotels.com/api/hotel/v1'
).replace(/\/+$/, '');

export const HOTEL_API_KEY = process.env.HOTEL_API_KEY || '';
export const AI_PROVIDER = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
export const AI_API_KEY = process.env.AI_API_KEY || process.env.GEMINI_API_KEY || '';
export const AI_MODEL =
  process.env.AI_MODEL || (AI_PROVIDER === 'openai' ? 'gpt-4o-mini' : 'gemini-3.5-flash-lite');
export const AI_BASE_URL = (
  process.env.AI_BASE_URL ||
  (AI_PROVIDER === 'openai'
    ? 'https://api.openai.com/v1'
    : 'https://generativelanguage.googleapis.com/v1beta')
).replace(/\/+$/, '');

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
