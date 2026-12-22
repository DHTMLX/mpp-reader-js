// A module worker for test/worker.test.ts: it imports the three entry points
// and reads the fixtures the test posts, in a web worker, which has no
// `DOMParser` of its own. It answers with what each entry gave.

import * as combined from "../../src/index.js";
import * as mppEntry from "../../src/mpp.js";
import * as mspdiEntry from "../../src/mspdi.js";

interface Request {
  mpp: Uint8Array;
  xml: Uint8Array;
}

/** A thrown value, reduced to what survives `postMessage`. */
function failure(action: () => unknown): { name: string; message: string; code?: string } | undefined {
  try {
    action();
    return undefined;
  } catch (error) {
    const { name, message, code } = error as Error & { code?: string };
    return { name, message, code };
  }
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage(message: unknown): void;
};

scope.onmessage = async (event) => {
  const { mpp, xml } = event.data;
  const before = {
    hasDomParser: typeof globalThis.DOMParser === "function",
    combinedMpp: combined.read(mpp),
    mppMpp: mppEntry.read(mpp),
    mspdiDetect: mspdiEntry.detect(xml),
    mspdiWithoutParser: failure(() => mspdiEntry.read(xml)),
  };
  const { DOMParser } = await import("@xmldom/xmldom");
  globalThis.DOMParser = DOMParser as unknown as typeof globalThis.DOMParser;
  scope.postMessage({ ...before, mspdiWithShim: mspdiEntry.read(xml) });
};
