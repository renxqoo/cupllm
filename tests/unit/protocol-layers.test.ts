import { posix } from "node:path";
import { expect, test } from "bun:test";

test("protocol conversion keeps each wire protocol in its own directory and the shared layers protocol-neutral", async () => {
  const root = "packages/ai/src/protocol";
  const protocols = ["chat", "responses", "messages", "gemini"];
  const forbidden = new Map<string, readonly string[]>([
    ...protocols.map(
      (name) => [name, [...protocols.filter((other) => other !== name), "convert"]] as const,
    ),
    ["ir", [...protocols, "convert"]],
    ["shared", [...protocols, "convert", "native", "review"]],
    ["wire", [...protocols, "convert", "native", "review", "shared"]],
  ]);
  const protocolComparison =
    /[!=]==\s*"(?:chat|responses|messages|gemini)"|case "(?:chat|responses|messages|gemini)":/;
  for (const layer of [...forbidden.keys(), "convert"]) {
    const files = await Array.fromAsync(new Bun.Glob(`${layer}/**/*.ts`).scan(root));
    expect(files.length, layer).toBeGreaterThan(0);
    for (const file of files) {
      const source = await Bun.file(`${root}/${file}`).text();
      for (const [, dependency] of source.matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
        const [target] = posix.join(posix.dirname(file), dependency!).split("/");
        expect(forbidden.get(layer) ?? [], `${file} imports ${dependency}`).not.toContain(target!);
      }
      if (["ir", "shared", "convert"].includes(layer))
        expect(source, file).not.toMatch(protocolComparison);
    }
  }
});
