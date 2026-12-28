/**
 * Minimal, dependency-free ZIP writer built on node:zlib.
 *
 * The diagnostic bundle used to rely on `Compress-Archive` (Windows PowerShell 5.1),
 * which is slow, machine-dependent and can hang without any diagnostics of its own.
 * Writing the archive in-process keeps the export deterministic: no external process,
 * no shell quoting, no locale/module lookups and no Unicode path surprises.
 *
 * The output is a standard PKZIP archive (deflate, UTF-8 names) that Windows
 * Explorer, .NET `ZipFile`, bsdtar and `unzip` all read without extra tooling.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const END_OF_CENTRAL_SIGNATURE = 0x06054b50;
const UTF8_NAME_FLAG = 0x0800;
const VERSION_NEEDED = 20;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() / 2) & 0x1f),
    day: (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f),
  };
}

/**
 * Walk a staged directory and yield one archive entry per regular file.
 * Symlinks and special files are skipped so the archive can never escape the
 * staging directory, and entries are read lazily to keep the memory footprint
 * at one file instead of the whole bundle.
 */
export function* collectArchiveEntries(dir, { prefix = "" } = {}) {
  const walk = function* (current, relative) {
    let items;
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items.sort((left, right) => left.name.localeCompare(right.name))) {
      const absolute = path.join(current, item.name);
      const next = relative ? `${relative}/${item.name}` : item.name;
      if (item.isDirectory()) {
        yield* walk(absolute, next);
      } else if (item.isFile()) {
        let data;
        let mtimeMs = Date.now();
        try {
          data = fs.readFileSync(absolute);
          mtimeMs = fs.statSync(absolute).mtimeMs;
        } catch {
          continue;
        }
        yield { name: prefix ? `${prefix}/${next}` : next, data, mtimeMs };
      }
    }
  };
  yield* walk(dir, "");
}

function buildEntry(name, data, mtimeMs) {
  const nameBytes = Buffer.from(name, "utf8");
  const deflated = zlib.deflateRawSync(data, { level: 6 });
  const useDeflate = deflated.length < data.length;
  const payload = useDeflate ? deflated : data;
  const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
  const { time, day } = dosDateTime(new Date(mtimeMs || Date.now()));
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
  localHeader.writeUInt16LE(VERSION_NEEDED, 4);
  localHeader.writeUInt16LE(UTF8_NAME_FLAG, 6);
  localHeader.writeUInt16LE(method, 8);
  localHeader.writeUInt16LE(time, 10);
  localHeader.writeUInt16LE(day, 12);
  localHeader.writeUInt32LE(crc32(data), 14);
  localHeader.writeUInt32LE(payload.length, 18);
  localHeader.writeUInt32LE(data.length, 22);
  localHeader.writeUInt16LE(nameBytes.length, 26);
  localHeader.writeUInt16LE(0, 28);
  return { nameBytes, payload, method, time, day, crc: crc32(data), uncompressedSize: data.length, localHeader };
}

/**
 * Write the staged directory as a ZIP file. The archive is built in a temporary
 * file and renamed into place, so a failed export never leaves a half-written
 * bundle behind for the user to open.
 */
export function writeZipFromDirectory(dir, zipPath, { prefix = "" } = {}) {
  const rootStat = fs.statSync(dir);
  if (!rootStat.isDirectory()) throw new Error(`Diagnostic staging path is not a directory: ${dir}`);
  const stagingPath = `${zipPath}.tmp`;
  const handle = fs.openSync(stagingPath, "w");
  const central = [];
  let offset = 0;
  let files = 0;
  try {
    for (const entry of collectArchiveEntries(dir, { prefix })) {
      const built = buildEntry(entry.name, entry.data, entry.mtimeMs);
      const record = Buffer.concat([built.localHeader, built.nameBytes, built.payload]);
      fs.writeSync(handle, record);
      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0);
      centralHeader.writeUInt16LE(VERSION_NEEDED, 4);
      centralHeader.writeUInt16LE(VERSION_NEEDED, 6);
      centralHeader.writeUInt16LE(UTF8_NAME_FLAG, 8);
      centralHeader.writeUInt16LE(built.method, 10);
      centralHeader.writeUInt16LE(built.time, 12);
      centralHeader.writeUInt16LE(built.day, 14);
      centralHeader.writeUInt32LE(built.crc, 16);
      centralHeader.writeUInt32LE(built.payload.length, 20);
      centralHeader.writeUInt32LE(built.uncompressedSize, 24);
      centralHeader.writeUInt16LE(built.nameBytes.length, 28);
      centralHeader.writeUInt16LE(0, 30);
      centralHeader.writeUInt16LE(0, 32);
      centralHeader.writeUInt16LE(0, 34);
      centralHeader.writeUInt16LE(0, 36);
      centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
      centralHeader.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([centralHeader, built.nameBytes]));
      offset += record.length;
      files += 1;
    }
    const centralBuffer = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(END_OF_CENTRAL_SIGNATURE, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(centralBuffer.length, 12);
    end.writeUInt32LE(offset, 16);
    end.writeUInt16LE(0, 20);
    fs.writeSync(handle, centralBuffer);
    fs.writeSync(handle, end);
  } catch (err) {
    fs.closeSync(handle);
    try { fs.rmSync(stagingPath, { force: true }); } catch {}
    throw err;
  }
  fs.closeSync(handle);
  if (!files) {
    try { fs.rmSync(stagingPath, { force: true }); } catch {}
    throw new Error(`Diagnostic staging directory is empty: ${dir}`);
  }
  try {
    fs.renameSync(stagingPath, zipPath);
  } catch (err) {
    try { fs.rmSync(stagingPath, { force: true }); } catch {}
    throw err;
  }
  return { bytes: fs.statSync(zipPath).size, files };
}
