import { expect, test } from "bun:test";
import { createTransport } from "../network.ts";

test("symptom: pinnedRequest mutates caller headers object in place and leaks first channel host onto subsequent channel retry", async () => {
  const seenHosts: string[] = [];
  const channel1 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seenHosts.push(request.headers.get("host") ?? "");
      return new Response("ch1");
    },
  });
  const channel2 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seenHosts.push(request.headers.get("host") ?? "");
      return new Response("ch2");
    },
  });
  const transport = createTransport(4, {
    dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
  });
  try {
    const sharedHeaders: Record<string, string> = {
      "content-type": "application/json",
      "x-trace": "retry-check",
    };
    const res1 = await transport.fetch(
      new URL(`http://channel-one.example:${channel1.port}/v1/chat`),
      { method: "POST", body: "{}", headers: sharedHeaders, headersValidated: true },
      true,
    );
    expect(await res1.text()).toBe("ch1");
    expect(sharedHeaders).toEqual({
      "content-type": "application/json",
      "x-trace": "retry-check",
    });

    const res2 = await transport.fetch(
      new URL(`http://127.0.0.1:${channel2.port}/v1/chat`),
      { method: "POST", body: "{}", headers: sharedHeaders, headersValidated: true },
      true,
    );
    expect(await res2.text()).toBe("ch2");
    expect(sharedHeaders).toEqual({
      "content-type": "application/json",
      "x-trace": "retry-check",
    });
    expect(seenHosts).toEqual([
      `channel-one.example:${channel1.port}`,
      `127.0.0.1:${channel2.port}`,
    ]);
  } finally {
    transport.close();
    await channel1.stop(true);
    await channel2.stop(true);
  }
});
