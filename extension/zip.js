// Minimal ZIP writer and reader, loaded as a classic script by the side panel (also
// importable in Node for tests).
//
//   const zip = new ZipWriter();
//   await zip.add('photo/abc.webp', blob);        // Blob, ArrayBuffer, Uint8Array or string
//   zip.addStored('photo/def.webp', blob, crc);   // already-known CRC: the data isn't read
//   const blob = zip.finish();                    // application/zip Blob
//
//   const reader = await ZipReader.open(file);    // File or Blob; reads only the directory
//   reader.entries.get('photos.csv')              // { name, method, crc, size, ... }
//   await reader.blob('photo/abc.webp', 'image/webp')
//
// The writer stores without compression (the contents are WebP images and a small CSV).
// The reader takes stored or deflated entries. Classic ZIP only (no ZIP64), so under
// 65,535 files and 4 GB in total.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

class ZipWriter {
  constructor(date = new Date()) {
    this.parts = [];
    this.central = [];
    this.offset = 0;
    this.time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    this.date = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  }

  async add(name, data) {
    let bytes;
    if (typeof data === 'string') bytes = new TextEncoder().encode(data);
    else if (data instanceof Uint8Array) bytes = data;
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else bytes = new Uint8Array(await data.arrayBuffer());
    this.addStored(name, bytes, crc32(bytes));
  }

  // data: Uint8Array or Blob (e.g. a slice of another zip, which then stays on disk
  // until the finished zip is saved); crc: CRC-32 of exactly those bytes.
  addStored(name, data, crc) {
    const nameBytes = new TextEncoder().encode(name);
    const size = data instanceof Blob ? data.size : data.length;
    if (this.offset + size > 0xfffffffe || this.central.length / 2 >= 0xfffe) {
      throw new Error('Export too large for a ZIP file (4 GB / 65,535 files)');
    }

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); // local file header signature
    local.setUint16(4, 20, true);          // version needed
    local.setUint16(6, 0x0800, true);      // flags: UTF-8 names
    local.setUint16(8, 0, true);           // method: stored
    local.setUint16(10, this.time, true);
    local.setUint16(12, this.date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);       // compressed size
    local.setUint32(22, size, true);       // uncompressed size
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);          // extra length
    this.parts.push(local.buffer, nameBytes, data);

    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);    // central directory signature
    cen.setUint16(4, 20, true);            // version made by
    cen.setUint16(6, 20, true);            // version needed
    cen.setUint16(8, 0x0800, true);
    cen.setUint16(10, 0, true);
    cen.setUint16(12, this.time, true);
    cen.setUint16(14, this.date, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, size, true);
    cen.setUint32(24, size, true);
    cen.setUint16(28, nameBytes.length, true);
    // 30 extra len, 32 comment len, 34 disk, 36 internal attrs, 38 external attrs: all 0
    cen.setUint32(42, this.offset, true);  // local header offset
    this.central.push(cen.buffer, nameBytes);

    this.offset += 30 + nameBytes.length + size;
  }

  finish() {
    const count = this.central.length / 2;
    const cdSize = this.central.reduce((n, p) => n + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);    // end of central directory signature
    end.setUint16(8, count, true);         // entries on this disk
    end.setUint16(10, count, true);        // entries total
    end.setUint32(12, cdSize, true);
    end.setUint32(16, this.offset, true);  // central directory offset
    return new Blob([...this.parts, ...this.central, end.buffer], { type: 'application/zip' });
  }
}

class ZipReader {
  constructor(file, entries) {
    this.file = file;
    this.entries = entries; // name -> { name, flags, method, crc, compressedSize, size, offset }
  }

  // Reads only the end of the file (the central directory), not the contents.
  static async open(file) {
    const tailLen = Math.min(file.size, 22 + 0xffff); // end record + longest comment
    const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip file');
    const count = tail.getUint16(eocd + 10, true);
    const cdSize = tail.getUint32(eocd + 12, true);
    const cdOffset = tail.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 files (over 4 GB or 65,535 files) aren\'t supported');

    const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
    const names = new TextDecoder();
    const entries = new Map();
    for (let p = 0, n = 0; n < count; n++) {
      if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip file');
      const nameLen = cd.getUint16(p + 28, true);
      const name = names.decode(new Uint8Array(cd.buffer, p + 46, nameLen));
      entries.set(name, {
        name,
        flags: cd.getUint16(p + 8, true),
        method: cd.getUint16(p + 10, true),
        crc: cd.getUint32(p + 16, true),
        compressedSize: cd.getUint32(p + 20, true),
        size: cd.getUint32(p + 24, true),
        offset: cd.getUint32(p + 42, true),
      });
      p += 46 + nameLen + cd.getUint16(p + 30, true) + cd.getUint16(p + 32, true);
    }
    return new ZipReader(file, entries);
  }

  // An entry's contents. Stored entries are a slice of the file (nothing is read yet).
  async blob(name, type = '') {
    const e = this.entries.get(name);
    if (!e) throw new Error(`Missing from the zip: ${name}`);
    if (e.flags & 1) throw new Error(`Encrypted zip entries aren't supported: ${name}`);
    const head = new DataView(await this.file.slice(e.offset, e.offset + 30).arrayBuffer());
    if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) throw new Error(`Damaged zip entry: ${name}`);
    const start = e.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    const raw = this.file.slice(start, start + e.compressedSize, type);
    if (e.method === 0) return raw;
    if (e.method === 8) {
      const out = await new Response(raw.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob();
      return type ? out.slice(0, out.size, type) : out;
    }
    throw new Error(`Unsupported compression (method ${e.method}): ${name}`);
  }

  async text(name) {
    return (await this.blob(name)).text();
  }
}

if (typeof module !== 'undefined') module.exports = { ZipWriter, ZipReader, crc32 };
