# mpp-reader-js

Read Microsoft Project files in JavaScript, `.mpp` and MS Project XML, in the browser or in Node.js.

You pass in the file and get back plain, typed objects: tasks, resources, assignments, dependencies, calendars and custom fields. Both formats give the same structure. The library only reads. It doesn't render, schedule or write files, and it does no I/O of its own.

- Pure TypeScript, no runtime dependencies
- Works in browsers, web workers and Node.js 18+
- `.mpp`: the MPP14 format family, Project 2010 and later
- MS Project XML (MSPDI): Project's "Save As XML", as bytes or as a string

## Install

```sh
npm install mpp-reader-js
```

## Quick start

```js
import { read } from "mpp-reader-js";

// file: a File from <input type="file" accept=".mpp,.xml">
const input = file.name.endsWith(".xml") ? await file.text() : new Uint8Array(await file.arrayBuffer());
const { project } = read(input);

for (const task of project.tasks) {
  console.log(task.id, task.name, task.start, task.duration?.minutes);
}
```

`read` tells the formats apart by content, so bytes of either format work too.

## Entry points

| Import | Reads | Use it when |
| --- | --- | --- |
| `mpp-reader-js` | `.mpp` and MS Project XML | your app accepts both |
| `mpp-reader-js/mpp` | `.mpp` only | your app opens only `.mpp` files |
| `mpp-reader-js/mspdi` | MS Project XML only | your app opens only `.xml` files |

`task size` prints the current minified and gzipped size of each entry's bundle.

All three export the same `detect`, `read`, `ReadError` and types, and `ReadError` is one class, so `instanceof` works across them. A per-format entry doesn't bundle the other reader. Given the other format, its `detect` returns `undefined` and its `read` throws: `not_a_container` from `/mpp` for XML, `unsupported_format` from `/mspdi` for `.mpp`.

```js
import { read } from "mpp-reader-js/mpp";
```

## API

### `detect(input)`

Returns `"mpp14"` or `"mspdi"` for a supported file and `undefined` for anything else. It reads only what it needs and never throws.

```js
detect(bytes); // "mpp14", "mspdi" or undefined
detect(await file.text()); // "mspdi" or undefined
```

### `read(input, options?)`

Decodes the whole file and returns `{ source, project, diagnostics }`. `input` is a `Uint8Array` (a Node.js `Buffer` is one), an `ArrayBuffer`, or a string. A string is XML text: a string that isn't XML throws `not_a_container`.

| Option | Default | Meaning |
| --- | --- | --- |
| `preserveUnknownFields` | `true` | Keep fields that have no stable name under their native key (`"mpp14:0x0B4000A4"`, `"mspdi:<Element>"`), with diagnostics that describe them. Set `false` for a shorter result. |
| `includeCustomFlags` | `true` | Include the `flag1` … `flag20` custom fields. |
| `documentMetadata` | `false` | `.mpp` only: read title, subject, author, manager and company from the OLE document properties. These values then replace the ones the project stores itself. |

### XML in Node.js and web workers

XML is parsed with the platform `DOMParser`. Browsers have it; Node.js and web workers don't. Set one from a DOM parser package before reading XML:

```js
import { DOMParser } from "@xmldom/xmldom";

globalThis.DOMParser = DOMParser;
```

Without it, `read` of an XML file throws an `Error` that says so. `.mpp` files and `detect` need no parser.

### `ReadError`

`read` throws a `ReadError` only when the file can't be read at all. Check `error.code`:

| `code` | Meaning | Extra properties |
| --- | --- | --- |
| `not_a_container` | neither an `.mpp` container nor an XML document | |
| `unsupported_format` | `.mpp`: a container, but not a supported project format. XML: not an MS Project XML document, or an encoding the reader doesn't support | `identity` |
| `password_protected` | the `.mpp` project is password protected | |
| `malformed` | `.mpp`: the damage keeps the entity tables out of reach. XML: invalid encoding or XML syntax; for syntax errors the message is the parser's, best effort | `stream`, `offset` |

```js
import { read, ReadError } from "mpp-reader-js";

try {
  const { project, diagnostics } = read(input);
} catch (error) {
  if (error instanceof ReadError) console.error(error.code, error.message);
  else throw error;
}
```

### Diagnostics

Smaller problems don't throw. A record that can't be decoded is skipped, the rest of the file is decoded.

## The result

`read` returns a `Decoded` object. All types are exported from the package, and `src/types.ts` documents every field. `source.format` is `"mpp14"` or `"mspdi"`.
Tasks come in display order. Entities refer to each other by `id`: `task.parent`, `assignment.task`, `assignment.resource`, `relation.from`, `task.calendar` and so on.

### Value conventions

- Field names and enum values are `snake_case`. A stored code the reader doesn't recognize becomes `{ unknown: <raw> }`.
- Dates are civil values with no timezone, `"YYYY-MM-DDTHH:MM:SS"`. Times of day are `"HH:MM:SS"`.
- Scaled values keep the stored number in `raw` next to the derived one: `duration.minutes`, `work.hours`, `cost.amount`, `units.percent`. A rate's `raw` is per hour whatever `unit` Project displays it in, or per unit of material when `unit` is `"flat"`.
- `extended` holds every decoded field that has no named property. Keys are custom field slots (`"text3"`, `"flag12"`) or native identifiers, and each value has a `type` tag (`text`, `date`, `cost`, `flag` and so on).
- Raw bytes are `Uint8Array` values: `notes.raw`, and `raw` of a `{ type: "binary" }` extended value.

`JSON.stringify` turns a `Uint8Array` into an object with numeric keys. To get number arrays instead:

```js
JSON.stringify(decoded, (_, value) => (value instanceof Uint8Array ? [...value] : value));
```

## Upgrading from 0.1.0

`readWithOptions` is gone. Pass the options to `read`:

```js
// 0.1.0
readWithOptions(bytes, false, false);
// now
read(bytes, { preserveUnknownFields: false, includeCustomFlags: false });
```

The `not_a_container` message now reads "input is neither a Compound File Binary container nor an XML document". See [CHANGELOG.md](CHANGELOG.md) for the rest.

## Development

```sh
pnpm install
pnpm test           # vitest in Node, XML through @xmldom/xmldom
pnpm test:browser   # the XML and entry-point tests in headless Chromium
                    # (once: pnpm exec playwright install chromium)
pnpm typecheck
pnpm build          # emits dist/: ES modules and type declarations
task size           # bundle size per entry point, treemaps in reports/
```

```text
src/
  index.ts          mpp-reader-js: detect, read, ReadError; dispatches by content
  mpp.ts            mpp-reader-js/mpp
  mspdi.ts          mpp-reader-js/mspdi
  api.ts            what the entries share: Bytes, ReadOptions
  types.ts          the decoded structure
  mpp/              the MPP14 reader
    cfb.ts          the Compound File Binary container
    generated/      generated field and type tables
  mspdi/            the MS Project XML reader
fixtures/mpp14/     sample .mpp files and their XML saves
test/golden/        expected output for every fixture
```

## Related projects

mpp-reader-js is inspired by [MPXJ](https://github.com/joniles/mpxj), the Java and .NET library for project files. It isn't a port of MPXJ and doesn't use any MPXJ code.

## License

[LGPL-3.0](LICENSE)

Copyright © XB Software
