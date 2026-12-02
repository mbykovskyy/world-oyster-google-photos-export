// Project zip import: a zip holding photos.csv (the export columns) and photo/,
// thumbnail/ and icon/ with a <sha>.webp per row, the same layout Export writes. The
// files may also sit in one folder inside the zip (e.g. "project/photos.csv"), as when
// a folder is zipped by hand. Every row is checked before anything changes; nothing is
// fetched from Google.

import { EXPORT_FIELDS } from './shared.js';

const URL_RE = /^https:\/\/photos\.google\.com\/(?:u\/\d+\/)?photo\/(AF1Qip[\w-]+)$/;
const DATE_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_ERRORS = 10;
export const PROJECT_DIRS = ['photo', 'thumbnail', 'icon'];

// RFC 4180: quoted cells may hold commas, quotes ("") and line breaks; \n or \r\n.
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.length > 1 || r[0] !== '');
}

// Where the project sits in the zip: '' or 'folder/' (the folder holding photos.csv).
export function projectPrefix(reader) {
  const csvs = [...reader.entries.keys()].filter((n) => /^(?:[^/]+\/)?photos\.csv$/.test(n));
  if (!csvs.length) throw new Error('The zip has no photos.csv.');
  if (csvs.length > 1) throw new Error(`The zip has more than one photos.csv: ${csvs.join(', ')}`);
  return csvs[0].slice(0, -'photos.csv'.length);
}

// The project's files for one photo, as zip entry names.
export const photoPaths = (prefix, sha) => PROJECT_DIRS.map((dir) => `${prefix}${dir}/${sha}.webp`);

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const coord = (s, max) => {
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && Math.abs(n) <= max ? s : undefined; // kept as written
};

// Checks every row; returns { rows } (nothing to fix) or { errors }.
// missing(sha) lists the photo's files the zip doesn't have.
// Coordinates stay as written in the CSV ("36.817600" stays that, not 36.8176), so
// an unchanged row exports exactly as imported. URLs lose any /u/N/: account numbers
// depend on sign-in order in a browser, so they aren't kept.
export async function checkCsv(text, missing) {
  const [head = [], ...body] = parseCsv(text.replace(/^\uFEFF/, ''));
  if (head.join(',') !== EXPORT_FIELDS.join(',')) return { errors: [`photos.csv must have the columns ${EXPORT_FIELDS.join(',')}`] };
  if (!body.length) return { errors: ['photos.csv has no photos.'] };

  const errors = [];
  const seen = new Set();
  const rows = [];
  for (const [i, cells] of body.entries()) {
    if (errors.length >= MAX_ERRORS) break;
    const line = i + 2;
    const bad = (msg) => errors.push(`Line ${line}: ${msg}`);
    if (cells.length !== EXPORT_FIELDS.length) { bad(`${cells.length} values instead of ${EXPORT_FIELDS.length}`); continue; }
    const [sha, url, date_local, place, lat, lng] = cells;
    const id = url.match(URL_RE)?.[1];
    if (!id) { bad(`not a Google Photos photo link: ${url}`); continue; }
    const canonical = `https://photos.google.com/photo/${id}`;
    if (!SHA_RE.test(sha) || sha !== await sha256Hex(canonical)) bad('sha doesn\'t match the photo link');
    if (seen.has(id)) bad('the same photo is listed twice');
    seen.add(id);
    if (!DATE_RE.test(date_local)) bad(`date_local isn't YYYY-MM-DDTHH:MM:SS: ${date_local}`);
    const latitude = coord(lat, 90), longitude = coord(lng, 180);
    if (latitude === undefined || longitude === undefined || (latitude === null) !== (longitude === null)) bad(`bad coordinates: ${lat}, ${lng}`);
    const gone = SHA_RE.test(sha) ? missing(sha) : [];
    if (gone.length) bad(`missing ${gone.join(', ')}`);
    rows.push({ id, sha, url: canonical, date_local, place: place || null, latitude, longitude });
  }
  return errors.length ? { errors } : { rows };
}

// Width and height from a WebP file's first 30 bytes (lossy VP8, lossless VP8L or
// extended VP8X), so tiles get their shape without decoding thousands of images.
export function webpSize(buf) {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 30));
  if (b.length < 30) return null;
  const tag = String.fromCharCode(...b.subarray(12, 16));
  if (tag === 'VP8 ') return [(b[26] | b[27] << 8) & 0x3fff, (b[28] | b[29] << 8) & 0x3fff];
  if (tag === 'VP8L') return [1 + ((b[22] & 0x3f) << 8 | b[21]), 1 + ((b[24] & 0x0f) << 10 | b[23] << 2 | (b[22] & 0xc0) >> 6)];
  if (tag === 'VP8X') return [1 + (b[24] | b[25] << 8 | b[26] << 16), 1 + (b[27] | b[28] << 8 | b[29] << 16)];
  return null;
}
