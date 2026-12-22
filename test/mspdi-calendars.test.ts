// MSPDI calendars on inline documents, ported from Rust `mspdi_calendars.rs`.
// Runs in Node (xmldom shim) and in Chromium.

import { expect, it } from "vitest";
import { read, type Calendar, type CalendarDay, type Decoded, type WorkPeriod } from "../src/index.js";
import { project } from "./xml.js";

const decode = (body: string): Decoded => read(project(body));

function day(dayType: number, times: [string, string][]): string {
  if (times.length === 0) {
    return `<WeekDay><DayType>${dayType}</DayType><DayWorking>0</DayWorking></WeekDay>`;
  }
  return `<WeekDay><DayType>${dayType}</DayType><DayWorking>1</DayWorking>${workingTimes(times)}</WeekDay>`;
}

function workingTimes(times: [string, string][]): string {
  const items = times
    .map(([from, to]) => `<WorkingTime><FromTime>${from}</FromTime><ToTime>${to}</ToTime></WorkingTime>`)
    .join("");
  return `<WorkingTimes>${items}</WorkingTimes>`;
}

function calendar(uid: number, base: number, inner: string): string {
  return `<Calendar><UID>${uid}</UID><Name>C${uid}</Name><BaseCalendarUID>${base}</BaseCalendarUID>${inner}</Calendar>`;
}

const calendars = (items: string[]): string => `<Calendars>${items.join("")}</Calendars>`;

const get = (decoded: Decoded, id: number): Calendar => decoded.project.calendars.find((item) => item.id === id)!;

const weekday = (item: Calendar, name: CalendarDay["weekday"]): CalendarDay =>
  item.week.find((entry) => entry.weekday === name)!;

/** `[inherited, minutes of working time]` per day, Sunday first. */
function summary(week: CalendarDay[]): [boolean, number][] {
  return week.map((entry) => {
    const periods = entry.periods ?? [];
    expect(entry.working).toBe(periods.length > 0);
    return [entry.inherited, periods.reduce((sum, period) => sum + period.duration.minutes, 0)];
  });
}

/** The end of a period as a time of day (Rust `WorkPeriod::to`). */
function end(period: WorkPeriod): string {
  const [hour, minute, second] = period.from.split(":").map(Number) as [number, number, number];
  const seconds = (hour * 3600 + minute * 60 + second + period.duration.minutes * 60) % 86_400;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

const NINE_TO_FIVE: [string, string][] = [
  ["08:00:00", "12:00:00"],
  ["13:00:00", "17:00:00"],
];

function standard(): string {
  const week = [1, 2, 3, 4, 5, 6, 7].map((dayType) => day(dayType, dayType >= 2 && dayType <= 6 ? NINE_TO_FIVE : [])).join("");
  return calendar(1, -1, `<WeekDays>${week}</WeekDays>`);
}

it("a derived calendar inherits the days it does not list", () => {
  const derived = calendar(2, 1, `<WeekDays>${day(2, [])}</WeekDays>`);
  const decoded = decode(calendars([standard(), derived]));
  const item = get(decoded, 2);
  expect(item.base).toBe(1);
  expect(summary(item.week)).toEqual([
    [true, 0],
    [false, 0],
    [true, 480],
    [true, 480],
    [true, 480],
    [true, 480],
    [true, 0],
  ]);
  expect(get(decoded, 1).week.every((entry) => !entry.inherited)).toBe(true);
  expect(get(decoded, 1).base).toBeUndefined();
});

it("a day missing from a base calendar uses the built-in week", () => {
  const week = `<WeekDays>${day(1, [])}${day(3, [["09:00:00", "10:00:00"]])}</WeekDays>`;
  const decoded = decode(calendars([calendar(1, -1, week)]));
  expect(summary(get(decoded, 1).week)).toEqual([
    [false, 0],
    [true, 480],
    [false, 60],
    [true, 480],
    [true, 480],
    [true, 480],
    [true, 0],
  ]);
  expect(weekday(get(decoded, 1), "monday").periods![1]!.from).toBe("13:00:00");
});

it("a period ending at or before its start ends the next day", () => {
  const week = `<WeekDays>${day(1, [["00:00:00", "00:00:00"]])}${day(2, [["20:00:00", "04:00:00"]])}</WeekDays>`;
  const decoded = decode(calendars([calendar(1, -1, week)]));
  const item = get(decoded, 1);
  const sunday = weekday(item, "sunday").periods![0]!;
  expect(sunday.duration.raw).toBe(14_400);
  expect(end(sunday)).toBe("00:00:00");
  expect(weekday(item, "monday").periods![0]!.duration.minutes).toBe(480);
});

function exception(kind: number, pattern: string): string {
  return (
    "<Exception><TimePeriod><FromDate>2027-01-04T00:00:00</FromDate>" +
    "<ToDate>2027-02-22T23:59:00</ToDate></TimePeriod><Occurrences>8</Occurrences>" +
    `<Name>E${kind}</Name><Type>${kind}</Type>${pattern}<DayWorking>0</DayWorking></Exception>`
  );
}

it("exceptions take dates at midnight and their recurrence from Type", () => {
  const exceptions = [
    exception(1, ""),
    exception(7, "<Period>3</Period>"),
    exception(6, "<Period>2</Period><DaysOfWeek>34</DaysOfWeek>"),
    exception(4, "<Period>1</Period><MonthDay>15</MonthDay>"),
    exception(5, "<Period>1</Period><MonthPosition>4</MonthPosition><MonthItem>4</MonthItem>"),
    exception(2, "<Month>0</Month><MonthDay>1</MonthDay>"),
    exception(3, "<Month>11</Month><MonthPosition>0</MonthPosition><MonthItem>3</MonthItem>"),
    exception(9, ""),
  ];
  const decoded = decode(calendars([calendar(1, -1, `<Exceptions>${exceptions.join("")}</Exceptions>`)]));
  const item = get(decoded, 1);
  const first = item.exceptions![0]!;
  expect(first.from).toBe("2027-01-04T00:00:00");
  expect(first.to).toBe("2027-02-22T00:00:00");
  expect([first.occurrences, first.working]).toEqual([8, false]);
  expect(item.exceptions!.map((entry) => entry.recurrence)).toEqual([
    { daily: { frequency: 1 } },
    { daily: { frequency: 3 } },
    { weekly: { frequency: 2, weekdays: ["monday", "friday"] } },
    { monthly_day: { frequency: 1, day: 15 } },
    { monthly_position: { frequency: 1, ordinal: 5, weekday: "monday" } },
    { yearly_day: { month: 1, day: 1 } },
    { yearly_position: { month: 12, ordinal: 1, weekday: "sunday" } },
    { unknown: { selector: 9 } },
  ]);
  expect(decoded.diagnostics.length).toBe(1);
  expect(decoded.diagnostics[0]!.code).toBe("unknown_value");
});

it("a working exception keeps its periods", () => {
  const inner =
    "<Exceptions><Exception><TimePeriod><FromDate>2027-01-18T00:00:00</FromDate>" +
    "<ToDate>2027-01-18T23:59:00</ToDate></TimePeriod><Type>1</Type>" +
    `<DayWorking>1</DayWorking>${workingTimes([["08:00:00", "10:00:00"]])}</Exception></Exceptions>`;
  const decoded = decode(calendars([calendar(1, -1, inner)]));
  const item = get(decoded, 1).exceptions![0]!;
  expect(item.working).toBe(true);
  expect(item.periods![0]!.duration.minutes).toBe(120);
});

it("legacy DayType 0 exceptions are read only without Exceptions", () => {
  const legacy =
    "<WeekDay><DayType>0</DayType><DayWorking>0</DayWorking><TimePeriod>" +
    "<FromDate>2026-10-01T00:00:00</FromDate><ToDate>2026-10-02T23:59:00</ToDate>" +
    "</TimePeriod></WeekDay>";
  let decoded = decode(calendars([calendar(1, -1, `<WeekDays>${legacy}</WeekDays>`)]));
  let exceptions = get(decoded, 1).exceptions!;
  expect(exceptions.length).toBe(1);
  expect(exceptions[0]!.to).toBe("2026-10-02T00:00:00");
  expect(exceptions[0]!.occurrences).toBe(2);
  expect(get(decoded, 1).week.every((entry) => entry.inherited)).toBe(true);

  const both = calendar(1, -1, `<WeekDays>${legacy}</WeekDays><Exceptions>${exception(1, "")}</Exceptions>`);
  decoded = decode(calendars([both]));
  exceptions = get(decoded, 1).exceptions!;
  expect(exceptions.length).toBe(1);
  expect(exceptions[0]!.name).toBe("E1");
});

it("work weeks inherit from their own calendar", () => {
  const inner =
    "<WorkWeeks><WorkWeek><TimePeriod><FromDate>2027-01-11T00:00:00</FromDate>" +
    "<ToDate>2027-01-24T23:59:00</ToDate></TimePeriod><Name>Crunch</Name>" +
    `<WeekDays>${day(2, [["07:00:00", "19:00:00"]])}</WeekDays></WorkWeek></WorkWeeks>`;
  const decoded = decode(calendars([standard(), calendar(2, 1, inner)]));
  const workWeek = get(decoded, 2).work_weeks![0]!;
  expect(workWeek.name).toBe("Crunch");
  expect(workWeek.to).toBe("2027-01-24T00:00:00");
  expect(summary(workWeek.week)[1]).toEqual([false, 720]);
  expect(summary(workWeek.week)[2]).toEqual([true, 480]);
});

it("a repeated calendar UID keeps the first", () => {
  const decoded = decode(calendars([standard(), calendar(1, -1, "")]));
  expect(decoded.project.calendars.length).toBe(1);
  expect(decoded.diagnostics[0]!.code).toBe("duplicate_key");
});

const resource = (uid: number, calendarUid: number): string =>
  `<Resource><UID>${uid}</UID><Name>R${uid}</Name><Type>1</Type><CalendarUID>${calendarUid}</CalendarUID></Resource>`;

it("the project calendar must name a base calendar", () => {
  const body = (uid: number): string =>
    `<CalendarUID>${uid}</CalendarUID>${calendars([standard(), calendar(2, 1, "")])}<Resources>${resource(1, 2)}</Resources>`;
  expect(decode(body(1)).project.properties.calendar).toBe(1);
  for (const uid of [9, 2]) {
    const decoded = decode(body(uid));
    expect(decoded.project.properties.calendar).toBeUndefined();
    expect(decoded.diagnostics.length).toBe(1);
    expect(decoded.diagnostics[0]!.code).toBe("unknown_value");
    expect(decoded.diagnostics[0]!.field).toBe("mspdi:CalendarUID");
    expect(decoded.project.properties.extended["mspdi:CalendarUID"]).toEqual({ type: "text", raw: String(uid) });
  }
  const none = decode(body(-1));
  expect(none.project.properties.calendar).toBeUndefined();
  expect(none.diagnostics).toEqual([]);
});

it("a calendar belongs to the first resource naming it", () => {
  const decoded = decode(
    `${calendars([standard(), calendar(2, 1, "")])}<Resources>${resource(4, 2)}${resource(3, 2)}</Resources>`,
  );
  expect(get(decoded, 2).resource).toBe(4);
  expect(get(decoded, 1).resource).toBeUndefined();
});

it("a resource naming a base calendar leaves it a base and project calendar", () => {
  const decoded = decode(`<CalendarUID>1</CalendarUID>${calendars([standard()])}<Resources>${resource(1, 1)}</Resources>`);
  expect(get(decoded, 1).resource).toBeUndefined();
  expect(decoded.project.properties.calendar).toBe(1);
  expect(decoded.project.resources[0]!.calendar).toBe(1);
  expect(decoded.diagnostics).toEqual([]);
});

it("a base UID naming itself or no calendar reads as a base calendar", () => {
  const decoded = decode(
    `<CalendarUID>2</CalendarUID>${calendars([standard(), calendar(2, 2, ""), calendar(3, 9, "")])}`,
  );
  expect(get(decoded, 2).base).toBeUndefined();
  expect(get(decoded, 3).base).toBeUndefined();
  expect(decoded.project.properties.calendar).toBe(2);
  // One aggregated diagnostic for both calendars.
  expect(decoded.diagnostics.map((item) => [item.code, item.field, item.occurrences])).toEqual([
    ["unknown_value", "mspdi:BaseCalendarUID", 2],
  ]);
  expect(get(decoded, 3).extended["mspdi:BaseCalendarUID"]).toEqual({ type: "text", raw: "9" });
  // Both resolve like a base calendar: Monday from the built-in week.
  expect(summary(get(decoded, 3).week)[1]).toEqual([true, 480]);
});

it("unreadable working times, work weeks and legacy exceptions are reported", () => {
  const week = `<WeekDays>${day(2, [
    ["8:00:00", "12:00:00"],
    ["13:00:00", "17:00:00"],
  ])}<WeekDay><DayType>0</DayType><DayWorking>0</DayWorking></WeekDay></WeekDays>`;
  const workWeek =
    "<WorkWeeks><WorkWeek><Name>No dates</Name><WeekDays>" +
    "<WeekDay><DayType>1</DayType><DayWorking>0</DayWorking></WeekDay>" +
    "</WeekDays></WorkWeek></WorkWeeks>";
  const decoded = decode(calendars([calendar(1, -1, `${week}${workWeek}`)]));
  const item = get(decoded, 1);
  expect(summary(item.week)[1]).toEqual([false, 240]);
  expect(item.work_weeks).toBeUndefined();
  expect(item.exceptions).toBeUndefined();
  expect(decoded.diagnostics.map((entry) => [entry.code, entry.stream ?? ""])).toEqual([
    ["record_skipped", "Project/Calendars/Calendar/WeekDays/WeekDay/WorkingTimes/WorkingTime"],
    ["record_skipped", "Project/Calendars/Calendar/WeekDays/WeekDay"],
    ["record_skipped", "Project/Calendars/Calendar/WorkWeeks/WorkWeek"],
  ]);
});
