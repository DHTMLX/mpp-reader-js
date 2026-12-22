// Node has no `DOMParser`; the reader takes it from `globalThis`, so the
// Node project installs the `@xmldom/xmldom` shim, as a Node.js user would.

import { DOMParser } from "@xmldom/xmldom";

globalThis.DOMParser = DOMParser as unknown as typeof globalThis.DOMParser;
