// gift.js - "make a bouquet for someone": the recipe a gift link carries, and its encoding.
//
// A recipe is { v, seed, counts: { kind: n }, theme, paper, ribbon, message }, where v is the format
// version, and theme, paper and ribbon are indexes into THEMES, PAPERS and RIBBONS. The link is
// …/web/#g<code>:
//
//   1 or 2     format version (it also stands for how giftDesign places the flowers)
//   9 or 12    chars: seed 24 bits, the counts in FLOWERS order, then theme, paper and ribbon 4 bits
//              each (and in format 2, two zeros)
//   …          the message, UTF-8 in base64url (encoded, not encrypted)
//   1 char     checksum, so a cut-off link is noticed
//
// It all sits after the #, so browsers don't send it to the server. Links already sent must keep
// working: don't reorder or resize anything here, or in the lists it indexes. Add a version.

// Format 1 had a limit for each kind; format 2 only limits the totals. New gifts use 2.
export const GIFT_VERSION = 2;

// bits and max: for each kind in a format 1 link. Random bouquets in the maker keep to max too.
export const FLOWERS = [
  { kind: 'daisy', bits: 2, max: 3 }, { kind: 'rose', bits: 2, max: 3 }, { kind: 'tulip', bits: 2, max: 3 },
  { kind: 'lily', bits: 2, max: 2 }, { kind: 'hibiscus', name: 'bunga raya', bits: 2, max: 2 },
  { kind: 'sunflower', bits: 1, max: 1 }, { kind: 'orchid', bits: 1, max: 1 },
  { kind: 'lavender', bits: 3, max: 6, filler: true }, { kind: 'babys', name: 'baby’s breath', bits: 3, max: 6, filler: true },
];
export const MAX_MAINS = 9, MAX_FILLERS = 6, MAX_MESSAGE = 80;
const COLOUR_CHOICES = 6;          // themes, papers and ribbons: six of each
const FORMATS = {
  1: { chars: 9, bits: (f) => f.bits, most: (f) => f.max },
  2: { chars: 12, bits: (f) => (f.filler ? 3 : 4), most: (f) => (f.filler ? MAX_FILLERS : MAX_MAINS) },
};
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export const total = (counts, filler) => FLOWERS.reduce((a, f) => a + (!!f.filler === filler ? counts[f.kind] || 0 : 0), 0);

export function validRecipe(r) {
  const mains = total(r.counts, false);
  return FLOWERS.every((f) => (r.counts[f.kind] || 0) <= FORMATS[r.v].most(f)) && mains >= 1 && mains <= MAX_MAINS && total(r.counts, true) <= MAX_FILLERS
    && [r.theme, r.paper, r.ribbon].every((i) => i < COLOUR_CHOICES);
}

// At most 80 characters (code points), never cutting an emoji made of several in half.
export function clip(text) {
  if ([...text].length <= MAX_MESSAGE) return text;
  const parts = typeof Intl !== 'undefined' && Intl.Segmenter ? Array.from(new Intl.Segmenter().segment(text), (s) => s.segment) : [...text];
  let out = '', n = 0;
  for (const p of parts) { n += [...p].length; if (n > MAX_MESSAGE) break; out += p; }
  return out;
}

// One line of plain text: no line breaks, control characters or invisible formatting (which could
// reorder or hide text), apart from the joiners that some scripts and emoji need.
export function cleanMessage(text) {
  return clip(text.normalize('NFC').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, '').replace(/\s+/g, ' ').trim());
}

const toB64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

// letters and digits only: some apps leave a trailing - or _ out of a link
function checksum(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return B64[((h ^ (h >>> 15)) >>> 0) % 62];
}

// in the recipe's own format, so sharing a gift again gives the link it came from
export function encodeGift(r) {
  const F = FORMATS[r.v];
  let bits = r.seed.toString(2).padStart(24, '0');
  for (const f of FLOWERS) bits += (r.counts[f.kind] || 0).toString(2).padStart(F.bits(f), '0');
  for (const i of [r.theme, r.paper, r.ribbon]) bits += i.toString(2).padStart(4, '0');
  bits = bits.padEnd(F.chars * 6, '0');
  let s = String(r.v);
  for (let i = 0; i < bits.length; i += 6) s += B64[parseInt(bits.slice(i, i + 6), 2)];
  if (r.message) s += toB64(new TextEncoder().encode(r.message));
  return s + checksum(s);
}

// The recipe, or null if the code is damaged, incomplete or from a version we don't know.
export function decodeGift(code) {
  try {
    code = code.replace(/[^\w-]+$/, '');   // a full stop or bracket picked up from the text around the link
    const F = FORMATS[code[0]];
    if (!F) return null;
    const body = code.slice(0, -1), msg = body.slice(1 + F.chars);
    if (body.length < 1 + F.chars || /[^\w-]/.test(body) || checksum(body) !== code.slice(-1)) return null;
    let bits = '', at = 0;
    for (const c of body.slice(1, 1 + F.chars)) bits += B64.indexOf(c).toString(2).padStart(6, '0');
    const take = (n) => parseInt(bits.slice(at, (at += n)), 2);
    const r = { v: +code[0], seed: take(24), counts: {}, theme: 0, paper: 0, ribbon: 0, message: '' };
    for (const f of FLOWERS) r.counts[f.kind] = take(F.bits(f));
    r.theme = take(4); r.paper = take(4); r.ribbon = take(4);
    if (!validRecipe(r)) return null;
    if (msg) {
      const bytes = fromB64(msg);
      if (toB64(bytes) !== msg) return null;
      r.message = cleanMessage(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    return r;
  } catch {
    return null;
  }
}
