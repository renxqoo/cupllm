import { expect, test } from "bun:test";

test("every exported backend declaration has a production consumer", async () => {
  const sources = new Map<string, string>();
  for (const pattern of [
    "packages/*/src/**/*.{ts,tsx}",
    "apps/*/src/**/*.{ts,tsx}",
    "scripts/**/*.ts",
  ])
    for await (const file of new Bun.Glob(pattern).scan("."))
      if (!file.includes("/__test__/") && !/\.test\.tsx?$/.test(file))
        sources.set(file, await Bun.file(file).text());
  const uses = new Map<string, number>();
  for (const source of sources.values()) {
    const code = source.replace(/export\s+(?:type\s+)?\{[^}]*\}\s*from\s*"[^"]+"/g, "");
    for (const [name] of code.matchAll(/[A-Za-z_$][\w$]*/g))
      uses.set(name, (uses.get(name) ?? 0) + 1);
  }
  const declaration =
    /^export\s+(?:async\s+)?(?:function\*?|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
  const declared = [...sources]
    .filter(([file]) =>
      /^(?:packages\/(?!console-ui)|apps\/(?:gateway|worker|console-api)\/)/.test(file),
    )
    .flatMap(([file, source]) =>
      [...source.matchAll(declaration)].map((m) => [file, m[1]!] as const),
    );
  expect(declared.length).toBeGreaterThan(500);
  const unused = declared.filter(([, name]) => uses.get(name) === 1);
  expect(unused.map(([file, name]) => `${file}:${name}`)).toEqual([]);
});
