import type { DateTime, TimeOfDay } from "./types.js";

const pad = (value: number, width = 2): string => String(value).padStart(width, "0");

// Howard Hinnant's civil calendar algorithm, using 1970-01-01 as day zero.
function civilFromDays(days: number): [number, number, number] {
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return [year, month, day];
}

/**
 * Days from 1970-01-01 to a civil date, the inverse of `civilFromDays`
 * (Rust `datetime::days_from_civil`).
 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month + (month > 2 ? -3 : 9);
  const doy = Math.trunc((153 * mp + 2) / 5) + day - 1;
  return era * 146_097 + yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy - 719_468;
}

/** 1983-12-31, the day number zero of the project epoch, in days from 1970. */
const PROJECT_EPOCH = 5112;

function format(days: number, seconds: number): DateTime {
  const [year, month, day] = civilFromDays(PROJECT_EPOCH + days);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${formatSeconds(seconds)}`;
}

function formatSeconds(seconds: number): string {
  const hour = Math.floor(seconds / 3600);
  const minute = Math.floor(seconds / 60) % 60;
  return `${pad(hour)}:${pad(minute)}:${pad(seconds % 60)}`;
}

/** A date from a project day number and tenths of a minute into that day. */
export function fromProjectDays(day: number, tenths: number): DateTime {
  return format(day, (tenths * 6) % 86_400);
}

/** A date from signed tenths of a minute since the project epoch. */
export function fromAbsoluteTenths(value: number): DateTime {
  const total = value * 6;
  const days = Math.floor(total / 86_400);
  return format(days, total - days * 86_400);
}

/**
 * A time of day from tenths of a minute since midnight, wrapping at 24 hours
 * (§4.1).
 */
export function timeOfDay(tenths: number): TimeOfDay {
  return formatSeconds((tenths * 6) % 86_400);
}
