import { inflateRawSync } from "node:zlib";
import { packagePath } from "./manifest.mjs";

export const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
export const MAX_PACKAGE_FILES = 128;
const decoder = new TextDecoder("utf-8", { fatal: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
  let n = initial;
  for (let i = 0; i < 8; i++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipError() {
  return new Error("Unsupported or damaged plugin ZIP");
}

function findEnd(archive) {
  for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 65_557); offset--) {
    if (archive.readUInt32LE(offset) === 0x06054b50 && offset + 22 + archive.readUInt16LE(offset + 20) === archive.length) {
      return offset;
    }
  }
  throw zipError();
}

function localData(archive, entry, centralStart) {
  const { offset, flags, method, name, packed, unpacked, crc } = entry;
  if (offset + 30 > centralStart || archive.readUInt32LE(offset) !== 0x04034b50 ||
      archive.readUInt16LE(offset + 6) !== flags || archive.readUInt16LE(offset + 8) !== method) throw zipError();
  const nameBytes = archive.readUInt16LE(offset + 26);
  const start = offset + 30 + nameBytes + archive.readUInt16LE(offset + 28);
  const end = start + packed;
  if (end > centralStart || !archive.subarray(offset + 30, offset + 30 + nameBytes).equals(name)) throw zipError();
  if (!(flags & 8) && (archive.readUInt32LE(offset + 14) !== crc ||
      archive.readUInt32LE(offset + 18) !== packed || archive.readUInt32LE(offset + 22) !== unpacked)) throw zipError();
  const compressed = archive.subarray(start, end);
  const data = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: Math.max(1, unpacked) });
  if (data.length !== unpacked || crc32(data) !== crc) throw zipError();
  return data;
}

export function readPluginZip(archive) {
  if (!Buffer.isBuffer(archive) || archive.length > MAX_PACKAGE_BYTES) throw zipError();
  const end = findEnd(archive);
  const count = archive.readUInt16LE(end + 10);
  const centralOffset = archive.readUInt32LE(end + 16);
  if (!count || count > MAX_PACKAGE_FILES || archive.readUInt32LE(end + 4) !== 0 ||
      archive.readUInt16LE(end + 8) !== count || centralOffset + archive.readUInt32LE(end + 12) !== end) throw zipError();
  const files = new Map();
  const entries = new Map();
  let total = 0;
  let position = centralOffset;
  for (let index = 0; index < count; index++) {
    if (position + 46 > end || archive.readUInt32LE(position) !== 0x02014b50) throw zipError();
    const flags = archive.readUInt16LE(position + 8);
    const method = archive.readUInt16LE(position + 10);
    const packed = archive.readUInt32LE(position + 20);
    const unpacked = archive.readUInt32LE(position + 24);
    const nameSize = archive.readUInt16LE(position + 28);
    const name = archive.subarray(position + 46, position + 46 + nameSize);
    const rawName = decoder.decode(name);
    const directory = rawName.endsWith("/");
    const file = packagePath(directory ? rawName.slice(0, -1) : rawName);
    const attrs = archive.readUInt32LE(position + 38);
    const type = (attrs >>> 16) & 0xf000;
    const next = position + 46 + nameSize + archive.readUInt16LE(position + 30) + archive.readUInt16LE(position + 32);
    if (next > end || archive.readUInt16LE(position + 34) !== 0 || (flags & ~0x080e) !== 0 ||
        (method !== 0 && method !== 8) || (type !== 0 && type !== (directory ? 0x4000 : 0x8000)) ||
        (attrs & 0x400) || (directory && unpacked)) throw zipError();
    const normalized = file.normalize("NFC").toLowerCase();
    if (entries.has(normalized)) throw new Error("Duplicate ZIP entry");
    entries.set(normalized, directory);
    total += unpacked;
    if (total > MAX_PACKAGE_BYTES) throw new Error("Expanded plugin ZIP exceeds size limit");
    const data = localData(archive, { offset: archive.readUInt32LE(position + 42), flags, method, name, packed,
      unpacked, crc: archive.readUInt32LE(position + 16) }, centralOffset);
    if (!directory) files.set(file, data);
    position = next;
  }
  if (position !== end) throw zipError();
  for (const name of entries.keys()) {
    const parts = name.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      if (entries.get(parts.slice(0, depth).join("/")) === false) throw new Error("ZIP file is used as a directory");
    }
  }
  return files;
}
