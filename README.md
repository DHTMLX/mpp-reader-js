# mpp-reader-js

Read Microsoft Project `.mpp` files in JavaScript, in the browser or in Node.js.

You pass in the file bytes and get back plain, typed objects: tasks, resources, assignments, dependencies, calendars and custom fields. The library only reads. It doesn't render, schedule or write files, and it does no I/O of its own.

- Pure TypeScript, no runtime dependencies
- Works in browsers, web workers and Node.js 18+
- Supports the MPP14 format family: Project 2010 and later

## Install

```sh
npm install mpp-reader-js
```

## Quick start

```js
import { read } from "mpp-reader-js";

const bytes = new Uint8Array(await file.arrayBuffer()); // or fs.readFileSync(path)
const { project } = read(bytes);

for (const task of project.tasks) {
  console.log(task.id, task.name, task.start, task.duration?.minutes);
}
```

## API

The package exports three functions

### `detect(bytes)`

Returns `"mpp14"` for a supported file and `undefined` for anything else. It reads only what it needs and never throws.

```js
detect(bytes); // "mpp14" or undefined
```

### `read(bytes, options?)`

Decodes the whole file and returns `{ source, project, diagnostics }`. `bytes` is a `Uint8Array` (a Node.js `Buffer` is one) or an `ArrayBuffer`.

| Option | Default | Meaning |
| --- | --- | --- |
| `preserveUnknownFields` | `true` | Keep fields that have no stable name under their native key (`"mpp14:0x0B4000A4"`), with diagnostics that describe them. Set `false` for a shorter result. |
| `includeCustomFlags` | `true` | Include the `flag1` … `flag20` custom fields. |
| `documentMetadata` | `false` | Read title, subject, author, manager and company from the OLE document properties. These values then replace the ones the project stores itself. |

### `readWithOptions(bytes, preserveUnknownFields, includeCustomFlags?)`

The same as `read`, with positional options.

### `ReadError`

`read` throws a `ReadError` only when the file can't be read at all. Check `error.code`:

| `code` | Meaning | Extra properties |
| --- | --- | --- |
| `not_a_container` | not a Compound File Binary container | |
| `unsupported_format` | a container, but not a supported project format | `identity` |
| `password_protected` | the project is password protected | |
| `malformed` | the damage keeps the entity tables out of reach | `stream` |

```js
import { read, ReadError } from "mpp-reader-js";

try {
  const { project, diagnostics } = read(bytes);
} catch (error) {
  if (error instanceof ReadError) console.error(error.code, error.message);
  else throw error;
}
```

### Diagnostics

Smaller problems don't throw. A record that can't be decoded is skipped, the rest of the file is decoded.

## The result

`read` returns a `Decoded` object. All types are exported from the package, and `src/types.ts` documents every field.
Tasks come in display order. Entities refer to each other by `id`: `task.parent`, `assignment.task`, `assignment.resource`, `relation.from`, `task.calendar` and so on.

### Value conventions

- Field names and enum values are `snake_case`. A stored code the reader doesn't recognize becomes `{ unknown: <raw> }`.
- Dates are civil values with no timezone, `"YYYY-MM-DDTHH:MM:SS"`. Times of day are `"HH:MM:SS"`.
- Scaled values keep the stored number in `raw` next to the derived one: `duration.minutes`, `work.hours`, `cost.amount`, `units.percent`.
- `extended` holds every decoded field that has no named property. Keys are custom field slots (`"text3"`, `"flag12"`) or native identifiers, and each value has a `type` tag (`text`, `date`, `cost`, `flag` and so on).
- Raw bytes are `Uint8Array` values: `notes.raw`, and `raw` of a `{ type: "binary" }` extended value.

`JSON.stringify` turns a `Uint8Array` into an object with numeric keys. To get number arrays instead:

```js
JSON.stringify(decoded, (_, value) => (value instanceof Uint8Array ? [...value] : value));
```

## Development

```sh
pnpm install
pnpm test        # vitest
pnpm typecheck
pnpm build       # emits dist/: ES modules and type declarations
```

```text
src/
  index.ts          public API: detect, read, readWithOptions, ReadError
  types.ts          the decoded structure
  mpp/              the MPP14 reader
    cfb.ts          the Compound File Binary container
    generated/      generated field and type tables
fixtures/mpp14/     sample .mpp files
test/golden/        expected output for every fixture
```

## Related projects

mpp-reader-js is inspired by [MPXJ](https://github.com/joniles/mpxj), the Java and .NET library for project files. It isn't a port of MPXJ and doesn't use any MPXJ code.

## License

[LGPL-3.0](LICENSE)

Copyright © XB Software
