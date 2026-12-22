// The entry points in a web worker, Chromium only: the
// fixtures are loaded here and posted, since `fixtureFile` takes its Node
// branch inside a worker. XML needs a `DOMParser` shim there.

import { describe, expect, it } from "vitest";
import { read } from "../src/index.js";
import { fixtureFile, inBrowser } from "./xml.js";

/** Posts the fixtures to a fresh module worker and waits for its answer. */
async function inWorker(request: { mpp: Uint8Array; xml: Uint8Array }): Promise<any> {
  const worker = new Worker(new URL("./worker/entries.ts", import.meta.url), { type: "module" });
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.onerror = (event) => reject(new Error(`worker failed: ${event.message}`));
      worker.postMessage(request);
    });
  } finally {
    worker.terminate();
  }
}

describe.runIf(inBrowser)("entry points in a web worker", () => {
  it("read .mpp everywhere, and XML through /mspdi once a DOMParser shim is set", async () => {
    const mpp = await fixtureFile("01_manual_basic.mpp");
    const xml = await fixtureFile("01_manual_basic.xml");
    const answer = await inWorker({ mpp, xml });

    expect(answer.hasDomParser).toBe(false);
    const expectedMpp = read(mpp);
    expect(answer.combinedMpp).toEqual(expectedMpp);
    expect(answer.mppMpp).toEqual(expectedMpp);

    expect(answer.mspdiDetect).toBe("mspdi");
    expect(answer.mspdiWithoutParser).toMatchObject({ name: "Error" });
    expect(answer.mspdiWithoutParser.message).toMatch(/DOMParser/);
    expect(answer.mspdiWithoutParser.code).toBeUndefined();

    const expectedXml = read(xml);
    expect(answer.mspdiWithShim.source.format).toBe("mspdi");
    expect(answer.mspdiWithShim.project.tasks.map((task: { name?: string }) => task.name)).toEqual(
      expectedXml.project.tasks.map((task) => task.name),
    );
  });
});
