import { expect, test } from "bun:test";
import { forEachSeed, type Random } from "../../../../tests/support/random.ts";
import { inCidrs, isCidrListSubset, isCidrSubset, isPublicAddress } from "../ip.ts";

type Address = { bits: string; family: 4 | 6 };

function randomBits(random: Random, length: number): string {
  return Array.from({ length }, () => random.pick(["0", "1"])).join("");
}

function randomAddress(random: Random): Address {
  const family = random.pick([4, 6] as const);
  return family === 4
    ? { family, bits: randomBits(random, 32) }
    : { family, bits: `001${randomBits(random, random.pick([13, 125]))}`.padEnd(128, "0") };
}

function neighbour(random: Random, { bits, family }: Address): Address {
  const kept = random.int(0, bits.length);
  return { family, bits: bits.slice(0, kept) + randomBits(random, bits.length - kept) };
}

function write(random: Random, { bits, family }: Address): string {
  const width = family === 4 ? 8 : 16;
  const groups = bits.match(new RegExp(`.{${width}}`, "g"))!.map((group) => parseInt(group, 2));
  if (family === 4) {
    const dotted = groups.join(".");
    return random.chance(0.2) ? `::ffff:${dotted}` : dotted;
  }
  const text = groups.map((group) => group.toString(16)).join(":");
  if (random.chance(0.5)) return text.replace(/(^|:)0(:0)+(:|$)/, "::");
  return random.chance(0.3) ? text.toUpperCase() : text;
}

function writeRange(random: Random, address: Address, prefix: number): string {
  const text = write(random, address);
  return `${text.startsWith("::ffff:") ? text.slice(7) : text}/${prefix}`;
}

function shares(left: Address, right: Address, prefix: number): boolean {
  return left.family === right.family && left.bits.slice(0, prefix) === right.bits.slice(0, prefix);
}

test("property: an address is inside a range exactly when their leading bits agree", async () => {
  await forEachSeed(4000, (random) => {
    const base = randomAddress(random);
    const prefix = random.int(0, base.bits.length);
    const address = random.chance(0.8) ? neighbour(random, base) : randomAddress(random);
    const range = writeRange(random, base, prefix);
    const text = write(random, address);
    expect(inCidrs(text, [range]), `${text} in ${range}`).toBe(shares(address, base, prefix));
  });
});

test("property: a range is a subset exactly when it is narrower and shares the parent prefix", async () => {
  await forEachSeed(4000, (random) => {
    const parent = randomAddress(random);
    const child = random.chance(0.8) ? neighbour(random, parent) : randomAddress(random);
    const parentPrefix = random.int(0, parent.bits.length);
    const childPrefix = random.int(0, child.bits.length);
    const expected = childPrefix >= parentPrefix && shares(child, parent, parentPrefix);
    const [childRange, parentRange] = [
      writeRange(random, child, childPrefix),
      writeRange(random, parent, parentPrefix),
    ];
    expect(isCidrSubset(childRange, parentRange), `${childRange} in ${parentRange}`).toBe(expected);
    expect(isCidrListSubset([childRange], [parentRange])).toBe(expected);
  });
});

test("property: no address of a private or reserved IPv4 range is public however it is written", async () => {
  const reserved = [
    ["00000000", 8],
    ["00001010", 8],
    ["0110010001", 10],
    ["01111111", 8],
    ["1010100111111110", 16],
    ["101011000001", 12],
    ["1100000010101000", 16],
    ["1110", 4],
    ["1111", 4],
  ] as const;
  await forEachSeed(1000, (random) => {
    const [prefix, length] = random.pick(reserved);
    const address: Address = { family: 4, bits: prefix + randomBits(random, 32 - length) };
    const text = write(random, address);
    expect(isPublicAddress(text), text).toBe(false);
  });
  expect(isPublicAddress("8.8.8.8")).toBe(true);
  expect(isPublicAddress("2606:4700:4700::1111")).toBe(true);
});
