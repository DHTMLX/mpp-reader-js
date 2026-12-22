// The decoded structure returned by `read`.
//
// The shape is the serialized form the mpp-reader specification defines:
//  absent optional fields are missing properties, field names are
// `snake_case`, identities are plain integers, and enumerations are
// `snake_case` strings. Raw byte content is a `Uint8Array`.

export type FormatId = "mpp14" | "mspdi";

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

// Every number is finite: a stored NaN or infinity is left absent and reported
// as `unknown_value`.

/** `raw` is thousandths of a minute. */
export interface Work {
  raw: number;
  hours: number;
}

/** `raw` is hundredths of a currency unit. */
export interface Cost {
  raw: number;
  amount: number;
}

/** `raw` is hundredths of a percent. */
export interface Units {
  raw: number;
  percent: number;
}

/**
 * The unit a rate is quoted in: the unit Project displays a time-based rate
 * in, or `"flat"` for a rate with no time component — a material resource's
 * price per unit of material. Project stores the same code for a cost
 * resource, which has no rate of its own.
 */
export type RateUnit = Unit | "flat";

/**
 * `raw` is the stored amount in major currency units: per hour whatever
 * time `unit` Project displays it in, or per unit of material when `unit` is
 * `"flat"`.
 */
export interface Rate {
  raw: number;
  unit: RateUnit;
}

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
 * A shared custom slot (`"text3"`, `"flag12"`, `"outline_code1"`), a
 * format-native field identifier (`"mpp14:0x0B4000A4"`, `"mspdi:0x0B400033"`),
 * or a source element with no base property (`"mspdi:FreeSlack"`).
 */
export type FieldKey = string;

export type Value =
  | { type: "flag"; raw: boolean }
  | { type: "integer"; raw: number }
  | { type: "number"; raw: number }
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
  /** The task's own cost, entered on the task and not on a resource; `cost` includes it. */
  fixed_cost?: Cost;
  fixed_cost_accrual?: Accrual;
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
  /**
   * Work resources: percent of full time. Material resources: the quantity;
   * with a `rate_scale`, the quantity per hour whatever the scale.
   */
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
  /**
   * The resource's rate table this assignment is priced by; absent, it is
   * table A. A table B–E the resource does not store has a rate of 0.
   */
  rate_table?: CostRateTableId;
  /**
   * Set for a material used per time: the unit its rate is displayed in.
   * `units` stays per hour whatever it is. A file can store a scale on an
   * assignment of another kind of resource; it means nothing there.
   */
  rate_scale?: Unit;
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

/** One of a resource's five cost-rate tables. */
export type CostRateTableId = "a" | "b" | "c" | "d" | "e" | Unknown;

/** A resource's prices over time. */
export interface CostRateTable {
  id: CostRateTableId;
  /**
   * In the order the file stores them, which is date order in files Project
   * writes. Never empty.
   */
  rates: CostRate[];
}

/** One row of a cost-rate table. */
export interface CostRate {
  /**
   * In force from this moment until the next row; absent on a first row with
   * no start of its own.
   */
  from?: DateTime;
  standard_rate?: Rate;
  overtime_rate?: Rate;
  cost_per_use?: Cost;
}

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
  /**
   * The rate tables the file stores, A first; absent when it stores none.
   * Without a table A the prices are `standard_rate`, `overtime_rate` and
   * `cost_per_use`; with one, those can be out of date.
   */
  rate_tables?: CostRateTable[];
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
