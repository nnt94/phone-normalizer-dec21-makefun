'use strict';
// Fastest Phone Normalizer: one pass over the input bytes, no strings per line.
//
// The rules are seven exact steps: drop a well-formed extension tail, remove
// noise (space, tab, hyphen, dot, slash, brackets), take at most one
// international prefix (+, 00 or 011; a bare ten digits starting 2-9 are a
// North American national number; any other leading 0 is INVALID), match one
// of 46 calling codes, drop one trunk 0 where the table has one, then check
// the national number's length and first digit (Italy keeps its 0, +1 must
// start 2-9). Anything else is INVALID.
//
// Speed: a 128-entry character-class table drives the scan, digits land in a
// reused byte array, and the calling-code table is packed into a flat
// 1000-entry lookup indexed by the first three digits, so a line costs one
// scan plus one table read. Answers are written straight into a pre-sized
// output buffer. main.ts is a one-line require of this file so Node's type
// stripping stays trivial; the work lives here in plain JavaScript.
const fs = require('fs');
const name = fs.readdirSync('/input')[0];
const buf = fs.readFileSync('/input/' + name);
const L = buf.length;
// Worst case per input byte is an empty line (1 byte in, "INVALID\n" out).
const out = Buffer.allocUnsafe(L * 8 + 64);
let o = 0;

// Character classes for everything except digits and LF, which the scan
// checks by range first (they are most of the input): 2 noise, 3 plus,
// 4 letter or #, 5 CR, 0 anything else (INVALID).
const cls = new Uint8Array(128);
for (const ch of ' \t-./()') cls[ch.charCodeAt(0)] = 2;
cls[43] = 3;
for (let c = 65; c <= 90; c++) cls[c] = cls[c + 32] = 4;
cls[35] = 4;
cls[13] = 5;

// The 46 calling codes as (code, trunk 0?, national-length mask) triples;
// mask bit (len - 6) is set for each allowed national length 6..11.
const T = [
  1, 0, 16, 20, 1, 28, 27, 1, 8, 30, 0, 16, 31, 1, 8, 32, 1, 12,
  33, 1, 8, 34, 0, 8, 39, 0, 63, 40, 1, 8, 41, 1, 8, 44, 1, 24,
  45, 0, 4, 46, 1, 14, 47, 0, 4, 48, 0, 8, 49, 1, 63, 51, 1, 12,
  52, 0, 16, 55, 1, 48, 56, 0, 8, 60, 1, 28, 61, 1, 8, 64, 1, 28,
  65, 0, 4, 66, 1, 12, 81, 1, 24, 82, 1, 28, 84, 1, 24, 86, 1, 48,
  90, 1, 16, 91, 1, 16, 92, 1, 24, 94, 1, 8, 212, 1, 8, 234, 1, 20,
  254, 1, 8, 351, 0, 8, 353, 1, 14, 380, 1, 8, 420, 0, 8, 852, 0, 4,
  886, 1, 12, 966, 1, 8, 971, 1, 12, 972, 1, 12,
];
// info[first three digits] packs: length mask (bits 0-5), trunk (bit 6),
// code length (bits 7-8), Italy keeps 0 (bit 9), +1 starts 2-9 (bit 10).
// No code begins with another, so filling each code's whole prefix range
// (100 slots for a 1-digit code, 10 for 2 digits, 1 for 3) never collides.
const info = new Int16Array(1000);
for (let i = 0; i < T.length; i += 3) {
  const code = T[i];
  const cl = code < 10 ? 1 : code < 100 ? 2 : 3;
  const v = T[i + 2] | (T[i + 1] << 6) | (cl << 7) |
    (code === 39 ? 512 : 0) | (code === 1 ? 1024 : 0);
  const start = cl === 1 ? code * 100 : cl === 2 ? code * 10 : code;
  const cnt = cl === 1 ? 100 : cl === 2 ? 10 : 1;
  for (let k = 0; k < cnt; k++) info[start + k] = v;
}

// Validate an extension tail starting at buf[i] (a letter or #): a marker
// (x, ext, ext., extension, #, any letter case), blanks, 1-6 digits, blanks,
// then the line end. Returns the index just past the line's LF (or L at end
// of file), or -1 if the tail is not exactly an extension.
function tail(i) {
  const c = buf[i];
  if (c === 35) {
    i++; // #
  } else if ((c | 32) === 120) {
    i++; // x
  } else if ((c | 32) === 101) {
    // ext, ext. or extension
    if ((buf[i + 1] | 32) !== 120 || (buf[i + 2] | 32) !== 116) return -1;
    i += 3;
    if (buf[i] === 46) {
      i++; // ext.
    } else if ((buf[i] | 32) === 101) {
      // extension: the remaining letters must be "ension"
      if ((buf[i + 1] | 32) !== 110 || (buf[i + 2] | 32) !== 115 ||
          (buf[i + 3] | 32) !== 105 || (buf[i + 4] | 32) !== 111 ||
          (buf[i + 5] | 32) !== 110) return -1;
      i += 6;
    }
  } else {
    return -1;
  }
  while (buf[i] === 32 || buf[i] === 9) i++;
  let cnt = 0;
  while (buf[i] >= 48 && buf[i] <= 57) { i++; cnt++; }
  if (cnt < 1 || cnt > 6) return -1;
  while (buf[i] === 32 || buf[i] === 9) i++;
  if (buf[i] === 13) i++;
  if (i >= L) return L;
  return buf[i] === 10 ? i + 1 : -1;
}

const d = new Uint8Array(128); // digits of the current line, as ASCII bytes
let i = 0;
while (i < L) {
  let n = 0;    // digit count
  let plus = 0; // a + was seen
  let bad = 0;  // line already INVALID; the rest is skipped
  for (;;) {
    if (i >= L) break;
    let c = buf[i];
    if (c >= 48 && c <= 57) {
      // A run of digits, the common case, in a tight loop.
      do { d[n++] = c; c = buf[++i]; } while (c >= 48 && c <= 57);
      continue;
    }
    if (c === 10) { i++; break; }
    const k = cls[c];
    if (k === 2) {
      do { c = buf[++i]; } while (cls[c] === 2);
      continue;
    } else if (k === 5) {
      // CR is only the CR of a CR LF line end.
      if (buf[i + 1] === 10) { i += 2; break; }
      bad = 1;
      while (i < L && buf[i] !== 10) i++;
      i++;
      break;
    } else if (k === 3) {
      if (plus || n) {
        bad = 1;
        while (i < L && buf[i] !== 10) i++;
        i++;
        break;
      }
      plus = 1;
      i++;
    } else if (k === 4) {
      const j = tail(i);
      if (j < 0) {
        bad = 1;
        while (i < L && buf[i] !== 10) i++;
        i++;
      } else {
        i = j;
      }
      break;
    } else {
      // A character that is no noise settles the line; skip to its end.
      bad = 1;
      while (i < L && buf[i] !== 10) i++;
      i++;
      break;
    }
  }

  // Steps 3-7 on the collected digits. start < 0 settles INVALID; the
  // North American ten-digit case answers directly.
  let start = -1;
  if (!bad && n > 0) {
    if (plus) {
      start = 0;
    } else if (d[0] === 48) {
      if (d[1] === 48) start = 2;                    // 00 prefix
      else if (d[1] === 49 && d[2] === 49) start = 3; // 011 prefix
      // any other leading 0: INVALID
    } else if (n === 10 && d[0] >= 50) {
      out[o++] = 43;
      out[o++] = 49;
      for (let k = 0; k < 10; k++) out[o++] = d[k];
      out[o++] = 10;
      continue;
    } else {
      start = 0;
    }
  }
  let done = 0;
  if (start >= 0) {
    const rem = n - start;
    // Shortest valid remainder is +39/+49 with 6 digits (8), longest is a
    // 2-digit code, trunk 0 and 11 digits (14).
    if (rem >= 8 && rem <= 14) {
      const v = info[(d[start] - 48) * 100 + (d[start + 1] - 48) * 10 +
        (d[start + 2] - 48)];
      if (v) {
        const codeEnd = start + ((v >> 7) & 3);
        let pos = codeEnd;
        if ((v & 64) && d[pos] === 48) pos++; // drop one trunk 0
        const nl = n - pos;
        if (nl >= 6 && nl <= 11 && ((v >> (nl - 6)) & 1) &&
            !(d[pos] === 48 && !(v & 512)) &&
            !((v & 1024) && d[pos] < 50)) {
          out[o++] = 43;
          for (let k = start; k < codeEnd; k++) out[o++] = d[k];
          for (let k = pos; k < n; k++) out[o++] = d[k];
          out[o++] = 10;
          done = 1;
        }
      }
    }
  }
  if (!done) {
    out[o++] = 73; out[o++] = 78; out[o++] = 86; out[o++] = 65;
    out[o++] = 76; out[o++] = 73; out[o++] = 68; out[o++] = 10;
  }
}
fs.writeFileSync('/output/' + name.slice(0, -2) + 'out', out.subarray(0, o));
