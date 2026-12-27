const HEADER_BASE64_LENGTH = 349_528;
const PNG_SIGNATURE = 0x89504e47;

export type ImageSize = { readonly width: number; readonly height: number };

function jpegSize(bytes: Buffer): ImageSize | undefined {
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame)
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}

export function imageSize(base64: string): ImageSize | undefined {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  if (header.length < 24) return undefined;
  let size: ImageSize | undefined;
  if (header.readUInt32BE(0) === PNG_SIGNATURE)
    size = { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  else if (header.readUInt16BE(0) === 0xffd8)
    size = jpegSize(Buffer.from(base64.slice(0, HEADER_BASE64_LENGTH), "base64"));
  return size && size.width > 0 && size.height > 0 ? size : undefined;
}
