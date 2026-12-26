import { describe, expect, test } from "bun:test";
import {
  decryptWithKeyring,
  encryptWithKeyring,
  parseEncryptionKeyring,
  secureEqual,
  sha256,
  verifier,
} from "../crypto.ts";

const KEY_1 = "11".repeat(32);
const KEY_2 = "22".repeat(32);

describe("secret and outbound boundaries", () => {
  test("secrets are compared and hashed with their pepper", () => {
    expect(secureEqual("abc", "abc")).toBe(true);
    expect(secureEqual("abc", "ab")).toBe(false);
    expect(sha256("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(verifier("token", "pepper")).toBe(verifier("token", "pepper"));
    expect(verifier("token", "pepper")).not.toBe(verifier("token", "other-pepper"));
  });

  test("parseEncryptionKeyring makes the first entry active and rejects malformed inputs", () => {
    const multi = parseEncryptionKeyring(` k2:${KEY_2} , k1:${KEY_1} `);
    expect(multi.activeKid).toBe("k2");
    expect([...multi.keys.keys()]).toEqual(["k2", "k1"]);

    for (const invalid of [
      "",
      "   ",
      "1234",
      "zz".repeat(32),
      KEY_1,
      `k1:${KEY_1},`,
      `k1:${KEY_1},k1:${KEY_2}`,
      `:${KEY_1}`,
      `bad id:${KEY_1}`,
      `k1:${KEY_1}:extra`,
    ]) {
      expect(() => parseEncryptionKeyring(invalid), invalid).toThrow();
    }
  });

  test("versioned keyring encryption supports rotation from key1 to key2 and retires old keys cleanly", () => {
    const aad = "channel_key:ch-1:ck-1";
    const secret = "sk-upstream-secret-value-utf8-密钥";
    const ringV1 = parseEncryptionKeyring(`k1:${KEY_1}`);

    const envelope1 = encryptWithKeyring(secret, ringV1, aad);
    const envelope1Second = encryptWithKeyring(secret, ringV1, aad);
    expect(envelope1).toMatch(/^v1:k1:[A-Za-z0-9+/]+={0,2}$/);
    expect(envelope1).not.toBe(envelope1Second);
    expect(envelope1).not.toContain(secret);
    expect(decryptWithKeyring(envelope1, ringV1, aad)).toBe(secret);

    const rotated = parseEncryptionKeyring(`k2:${KEY_2},k1:${KEY_1}`);
    expect(decryptWithKeyring(envelope1, rotated, aad)).toBe(secret);

    const reencrypted = encryptWithKeyring(secret, rotated, aad);
    expect(reencrypted.startsWith("v1:k2:")).toBe(true);
    expect(decryptWithKeyring(reencrypted, rotated, aad)).toBe(secret);

    const retired = parseEncryptionKeyring(`k2:${KEY_2}`);
    expect(decryptWithKeyring(reencrypted, retired, aad)).toBe(secret);
    expect(() => decryptWithKeyring(envelope1, retired, aad)).toThrow(/Unknown encryption key id/);

    expect(decryptWithKeyring(encryptWithKeyring("", ringV1, aad), ringV1, aad)).toBe("");
  });

  test("versioned keyring decryption fails on wrong AAD, tampered auth tag, tampered payload, kid swap, or invalid envelope format", () => {
    const aad = "channel_key:ch-42:ck-7";
    const ring = parseEncryptionKeyring(`k2:${KEY_2},k1:${KEY_1}`);
    const envelope = encryptWithKeyring("super-secret-api-key", ring, aad);

    expect(() => decryptWithKeyring(envelope, ring, "channel_key:ch-42:ck-8")).toThrow();

    const [version, kid, payloadB64] = envelope.split(":");
    const raw = Buffer.from(payloadB64!, "base64");

    const tamperedTag = Buffer.from(raw);
    tamperedTag[12] = tamperedTag[12]! ^ 0xff;
    expect(() =>
      decryptWithKeyring(`${version}:${kid}:${tamperedTag.toString("base64")}`, ring, aad),
    ).toThrow();

    const tamperedIv = Buffer.from(raw);
    tamperedIv[0] = tamperedIv[0]! ^ 0x01;
    expect(() =>
      decryptWithKeyring(`${version}:${kid}:${tamperedIv.toString("base64")}`, ring, aad),
    ).toThrow();

    const tamperedCiphertext = Buffer.from(raw);
    tamperedCiphertext[tamperedCiphertext.length - 1] =
      tamperedCiphertext[tamperedCiphertext.length - 1]! ^ 0x01;
    expect(() =>
      decryptWithKeyring(`${version}:${kid}:${tamperedCiphertext.toString("base64")}`, ring, aad),
    ).toThrow();

    const sameKeyMaterialRing = parseEncryptionKeyring(`k2:${KEY_1},k1:${KEY_1}`);
    const boundToK2 = encryptWithKeyring("bound", sameKeyMaterialRing, aad);
    const swappedKid = boundToK2.replace("v1:k2:", "v1:k1:");
    expect(() => decryptWithKeyring(swappedKid, sameKeyMaterialRing, aad)).toThrow();

    for (const malformed of [
      payloadB64!,
      `v2:k2:${payloadB64}`,
      `v1:k2:${Buffer.alloc(10).toString("base64")}`,
      "v1:k2:not-base64!!!",
    ]) {
      expect(() => decryptWithKeyring(malformed, ring, aad), malformed).toThrow();
    }
  });
});
