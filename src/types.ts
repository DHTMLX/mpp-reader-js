// The decoded structure returned by `read`.
//
// The shape is the serialized form the mpp-reader specification defines:
//  absent optional fields are missing properties, field names are
// `snake_case`, identities are plain integers, and enumerations are
// `snake_case` strings. Raw byte content is a `Uint8Array`.

export type FormatId = "mpp14";

export type Protection = "none" | "legacy" | "read_protected" | "write_reserved";

/** A stored code the reader does not recognize, kept as its raw value. */
export interface Unknown {
  unknown: number;
}

/** A civil date and time with no timezone: `"YYYY-MM-DDTHH:MM:SS"`. */
export type DateTime = string;

/** A wall-clock time with no date: `"HH:MM:SS"`. */
export type TimeOfDay = string;

/** A unique identifier in its canonical lowercase form. */
export type Guid = string;

export interface Decoded {
  source: SourceInfo;
  project: ProjectFile;
  diagnostics: Diagnostic[];
}

export interface SourceInfo {
  format: FormatId;
  producer?: Producer;
  protection: Protection;
}

export interface Producer {
  /** For example `"Microsoft.Project 14.0"`. */
  application: string;
  /** For example `14`. */
  version?: number;
}

// --- Diagnostics -----------------------------------------------------------

export type Severity = "info" | "warning" | "error";

export type DiagnosticCode =
  | "record_skipped"
  | "record_truncated"
  | "count_mismatch"
  | "duplicate_key"
  | "unknown_value"
  | "unknown_field"
  | "malformed_descriptor"
  | "fallback_field_map"
  | "unverified_layout"
  | "opaque_content";

export type EntityRef =
  | "project"
  | { calendar: number }
  | { resource: number }
  | { task: number }
  | { assignment: number }
  | { relation: number };

export interface Diagnostic {
  severity: Severity;
  code: DiagnosticCode;
  /** Container path, for example `"   114/TBkndTask/FixedData"`. */
  stream?: string;
  /** Byte offset within that stream. */
  offset?: number;
  entity?: EntityRef;
  field?: FieldKey;
  /** How many times the condition was met; the first occurrence is described. */
  occurrences: number;
  message: string;
}

// --- Scalars ---------------------------------------------------------------

export type BaseUnit =
  | "minutes"
  | "hours"
  | "days"
  | "weeks"
  | "months"
  | "years"
  | "percent"
  | "project_default";

/** A unit, `elapsed_`-prefixed when it counts calendar rather than working time. */
export type Unit = BaseUnit | `elapsed_${BaseUnit}` | Unknown;

export interface Duration {
  /** Tenths of a minute. */
  raw: number;
  unit: Unit;
  minutes: number;
  estimated: boolean;
}

/**
 * A stored binary64 that is not finite: `raw` is absent and `raw_bits` holds
 * the stored bit pattern, for example `"0x7FF8000000000000"`.
 */
export interface NonFinite {
  raw?: undefined;
  raw_bits: string;
}

type Finite<T> = T & { raw_bits?: undefined };

/** `raw` is thousandths of a minute. */
export type Work = Finite<{ raw: number; hours: number }> | NonFinite;

/** `raw` is hundredths of a currency unit. */
export type Cost = Finite<{ raw: number; amount: number }> | NonFinite;

/** `raw` is hundredths of a percent. */
export type Units = Finite<{ raw: number; percent: number }> | NonFinite;

/** `raw` is currency per `unit`. */
export type Rate = (Finite<{ raw: number }> | NonFinite) & { unit: Unit };

export interface Percentage {
  raw: number;
}

export interface Priority {
  raw: number;
}

export interface Notes {
  /** The stored rich-text bytes. */
  raw: Uint8Array;
  /** The plain-text reduction, once a format decodes it. */
  text?: string;
}

// --- Extended properties ---------------------------------------------------

/**
 * A shared custom slot (`"text3"`, `"flag12"`, `"outline_code1"`) or a
 * format-native field identifier (`"mpp14:0x0B4000A4"`).
 */
export type FieldKey = string;

export type Value =
  | { type: "flag"; raw: boolean }
  | { type: "integer"; raw: number }
  | ({ type: "number" } & (Finite<{ raw: number }> | NonFinite))
  | { type: "text"; raw: string }
  | { type: "date"; raw: DateTime }
  | ({ type: "duration" } & Duration)
  | ({ type: "work" } & Work)
  | ({ type: "cost" } & Cost)
  | ({ type: "units" } & Units)
  | ({ type: "rate" } & Rate)
  | { type: "guid"; raw: Guid }
  | { type: "binary"; raw: Uint8Array };

/** Everything decoded that has no base property, in specification order. */
export type Extended = Record<FieldKey, Value>;

// --- Domain ----------------------------------------------------------------

export interface ProjectFile {
  properties: ProjectProperties;
  calendars: Calendar[];
  resources: Resource[];
  /** In display order. */
  tasks: Task[];
  assignments: Assignment[];
  relations: Relation[];
  custom_fields: CustomFieldCatalog;
}

export type Weekday =
  | "sunday"
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday";

export type ScheduleFrom = "start" | "finish" | Unknown;

export type TaskType = "fixed_units" | "fixed_duration" | "fixed_work" | Unknown;

export interface ProjectProperties {
  guid?: Guid;
  title?: string;
  subject?: string;
  author?: string;
  manager?: string;
  company?: string;
  start?: DateTime;
  finish?: DateTime;
  minutes_per_day?: number;
  minutes_per_week?: number;
  days_per_month?: number;
  /** The project calendar: the base calendar applied to tasks without one. */
  calendar?: number;
  /** The first day of the week ("Week starts on"). */
  week_start?: Weekday;
  /** Scheduled forward from the start or backward from the finish. */
  schedule_from?: ScheduleFrom;
  /** "Tasks will always honor their constraint dates". */
  honor_constraints?: boolean;
  /** The task type given to new tasks. */
  default_task_type?: TaskType;
  extended: Extended;
}

export type Scheduling = "auto" | "manual";

export type ConstraintKind =
  | "as_soon_as_possible"
  | "as_late_as_possible"
  | "must_start_on"
  | "must_finish_on"
  | "start_no_earlier_than"
  | "start_no_later_than"
  | "finish_no_earlier_than"
  | "finish_no_later_than"
  | "start_on"
  | "finish_on"
  | Unknown;

export interface Constraint {
  kind: ConstraintKind;
  date?: DateTime;
}

export interface Task {
  id: number;
  display_id?: number;
  parent?: number;
  outline_level?: number;
  name?: string;
  wbs?: string;
  guid?: Guid;
  scheduling?: Scheduling;
  start?: DateTime;
  finish?: DateTime;
  duration?: Duration;
  actual_start?: DateTime;
  actual_finish?: DateTime;
  constraint?: Constraint;
  deadline?: DateTime;
  work?: Work;
  cost?: Cost;
  percent_complete?: Percentage;
  percent_work_complete?: Percentage;
  task_type?: TaskType;
  effort_driven?: boolean;
  /** The delay leveling added before the task starts. */
  leveling_delay?: Duration;
  priority?: Priority;
  calendar?: number;
  milestone?: boolean;
  /** Present, and `true`, only for a task that has children. */
  summary?: true;
  /** Present, and `true`, only for an expanded summary task. */
  open?: true;
  active?: boolean;
  notes?: Notes;
  extended: Extended;
}

/** One resource working on one task. */
export interface Assignment {
  id: number;
  task: number;
  resource: number;
  guid?: Guid;
  /** Work resources: percent of full time. Material resources: the quantity. */
  units?: Units;
  start?: DateTime;
  finish?: DateTime;
  work?: Work;
  actual_work?: Work;
  remaining_work?: Work;
  overtime_work?: Work;
  cost?: Cost;
  actual_cost?: Cost;
  remaining_cost?: Cost;
  /** The delay leveling added to this assignment. */
  leveling_delay?: Duration;
  /** How long after the task start this resource starts working. */
  delay?: Duration;
  notes?: Notes;
  extended: Extended;
}

export type RelationKind =
  | "finish_to_finish"
  | "finish_to_start"
  | "start_to_finish"
  | "start_to_start"
  | Unknown;

/** A dependency between two tasks. */
export interface Relation {
  id: number;
  /** The predecessor task. */
  from: number;
  /** The successor task. */
  to: number;
  type: RelationKind;
  /** A lead is a negative `raw`. */
  lag: Duration;
  extended: Extended;
}

export type ResourceKind = "work" | "material" | "cost";

export type Accrual = "start" | "end" | "prorated" | Unknown;

export interface Resource {
  id: number;
  display_id?: number;
  name?: string;
  initials?: string;
  group?: string;
  code?: string;
  email?: string;
  material_label?: string;
  guid?: Guid;
  kind?: ResourceKind;
  calendar?: number;
  max_units?: Units;
  peak_units?: Units;
  standard_rate?: Rate;
  overtime_rate?: Rate;
  cost_per_use?: Cost;
  accrue_at?: Accrual;
  available_from?: DateTime;
  available_to?: DateTime;
  work?: Work;
  actual_work?: Work;
  remaining_work?: Work;
  overtime_work?: Work;
  cost?: Cost;
  actual_cost?: Cost;
  remaining_cost?: Cost;
  notes?: Notes;
  extended: Extended;
}

/**
 * A working-time calendar. Day inheritance is resolved: `periods` and
 * `working` describe the effective day, and `inherited` records that the
 * source deferred to the base calendar or to the built-in default week.
 */
export interface Calendar {
  id: number;
  name?: string;
  /** The calendar this one derives from; absent for a base calendar. */
  base?: number;
  /** The resource this calendar belongs to, when it is a resource calendar. */
  resource?: number;
  guid?: Guid;
  /** Exactly seven days, Sunday first. */
  week: CalendarDay[];
  exceptions?: CalendarException[];
  work_weeks?: WorkWeek[];
  extended: Extended;
}

export interface CalendarDay {
  weekday: Weekday;
  /** The source stored "use the base calendar or the built-in default". */
  inherited: boolean;
  working: boolean;
  /** Absent when the day is non-working. */
  periods?: WorkPeriod[];
}

/** One working interval: a start time and the stored length. */
export interface WorkPeriod {
  from: TimeOfDay;
  duration: Duration;
}

export interface CalendarException {
  name?: string;
  from: DateTime;
  to: DateTime;
  working: boolean;
  periods?: WorkPeriod[];
  /** Recurrence instances, not days. */
  occurrences?: number;
  recurrence?: Recurrence;
}

export interface WorkWeek {
  name?: string;
  from: DateTime;
  to: DateTime;
  week: CalendarDay[];
}

export type Recurrence =
  | { daily: { frequency: number } }
  | { weekly: { frequency: number; weekdays: Weekday[] } }
  | { monthly_day: { frequency: number; day: number } }
  | { monthly_position: { frequency: number; ordinal: number; weekday: Weekday } }
  | { yearly_day: { month: number; day: number } }
  | { yearly_position: { month: number; ordinal: number; weekday: Weekday } }
  | { unknown: { selector: number } };

export interface CustomFieldCatalog {
  definitions: CustomFieldDefinition[];
}

export interface CustomFieldDefinition {
  key: FieldKey;
  name?: string;
}
