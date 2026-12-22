# Changelog

## 0.2.0 - 2026-12-22

### Breaking

- `readWithOptions` is removed. Pass the options to `read`:
  `readWithOptions(bytes, p, f)` becomes
  `read(bytes, { preserveUnknownFields: p, includeCustomFlags: f ?? true })`.

- Numbers are always finite. A stored NaN or infinity is left absent and
  reported as `unknown_value`; before, the value was `{ raw_bits }`. The
  `NonFinite` type is removed.
- Rate tables, fixed costs and an assignment's rate table and scale are no
  longer in `extended` under their native keys; use the properties below.

### Added

- Cost data, from `.mpp` and MS Project XML: `resource.rate_tables` (cost-rate
  tables A–E with dated rows), `assignment.rate_table` and
  `assignment.rate_scale` (the table an assignment is priced by, the time unit
  of a material used per time), `task.fixed_cost` and
  `task.fixed_cost_accrual`.
- MS Project XML (MSPDI, Project's "Save As XML"): `read` and `detect`
  accept it as bytes or as a string, and dispatch by content. The result has
  the same structure as for `.mpp`: tasks, relations, resources,
  assignments and calendars, with `source.format: "mspdi"` and
  `"mspdi:<Element>"` keys for fields with no format-neutral name.
- String input: a string is XML text; a string that is not XML throws
  `not_a_container`.
- Reading XML needs `globalThis.DOMParser`. Browsers have it; in Node.js and
  web workers set it from a package such as `@xmldom/xmldom`. `.mpp` files
  need no parser, and there is still no runtime dependency.
- Entry points `mpp-reader-js/mpp` (`.mpp` only) and
  `mpp-reader-js/mspdi` (MS Project XML only), with the same exports as
  `mpp-reader-js`, so an app that reads one format bundles only its reader.

### Changed

- `.mpp` output follows the reference reader's fixes for files saved by
  Project 2013 and later: collapsed summary tasks keep their state (`open`),
  a new file's base calendar is no longer reported as a resource calendar,
  calendar inheritance resolves along the `base` chain and through cycles,
  the resource unique ID is read where the field map puts it, and three
  `unverified_layout` warnings (task metadata, resource type, relation lag)
  are gone.
- The `not_a_container` message is now "input is neither a Compound File
  Binary container nor an XML document".
- `standard_rate.unit` and `overtime_rate.unit` of material and
  cost resources are now reported as `"flat"`.
- Matches the Rust reader `mpp-reader` 0.2.0.

### Fixed

- A task's identity now comes from its mapped `UNIQUE_ID` field, the record's
  leading integer is used only as fallback.
- Inherited days on a base calendar got the wrong working hours in files whose
  default week isn't Monday–Friday 08:00–12:00, 13:00–17:00. Now the reader uses
  the week stored in the file, which depends on the locale.

## 0.1.0 - 2026-12-07

- Initial release: a pure JavaScript lib that decodes MPP14 files (calendars,
  resources, tasks, relations, assignments, project properties, and diagnostics).
