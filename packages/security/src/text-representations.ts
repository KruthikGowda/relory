import { AppError } from '../../domain/src/index.js';

const MAX_BYTES = 128 * 1024;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_VARIANTS = 1024;
const MAX_LAYERS = 8;
const blocked = (): never => {
  throw new AppError('SENSITIVE_CONTENT_DETECTED', 422);
};

function htmlDecode(value: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    colon: ':',
    tab: '\t',
    newline: '\n',
    commat: '@',
  };
  return value.replace(
    /&(#x[0-9a-f]{1,6};?|#\d{1,7};?|(?:amp|lt|gt|quot|apos|colon|tab|newline|commat);)/gi,
    (original, entity: string) => {
      entity = entity.replace(/;$/, '');
      if (!entity.startsWith('#')) return named[entity.toLowerCase()] ?? original;
      const code =
        entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : original;
    },
  );
}
function decodeText(value: string): string {
  let decoded = value;
  // Decode valid scalar runs independently: a malformed UTF-8 escape in one field
  // cannot poison percent decoding for another field or another run.
  decoded = decoded.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return Buffer.from(
        [...run.matchAll(/%([0-9a-f]{2})/gi)].map((match) => parseInt(match[1]!, 16)),
      ).toString('utf8');
    }
  });
  decoded = htmlDecode(decoded);
  decoded = decoded.replace(
    /\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi,
    (_m, unicode: string | undefined, hex: string | undefined) =>
      String.fromCharCode(parseInt(unicode ?? hex!, 16)),
  );
  return decoded;
}

function asciiControl(character: string): boolean {
  const code = character.codePointAt(0)!;
  return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
}
function criticalControl(character: string): boolean {
  const code = character.codePointAt(0)!;
  return (
    [0, 8, 27, 127].includes(code) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}
/** Scan-only forms. Never execute, persist, or return the decoded representations. */
export function textRepresentations(value: unknown): {
  all: Set<string>;
  folded: Set<string>;
  controlText: Set<string>;
} {
  const originals = new Set<string>();
  const values: string[] = [];
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  const objects = new WeakSet<object>();
  let bytes = 0;
  let nodes = 0;
  const collect = (text: string) => {
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_BYTES) blocked();
    originals.add(text);
  };
  while (stack.length) {
    const next = stack.pop()!;
    if (++nodes > 4096 || next.depth > 32) blocked();
    if (typeof next.value === 'string') {
      collect(next.value);
      values.push(next.value);
    } else if (next.value && typeof next.value === 'object') {
      if (objects.has(next.value)) blocked();
      objects.add(next.value);
      for (const [key, item] of Object.entries(next.value)) {
        collect(key);
        stack.push({ value: item, depth: next.depth + 1 });
      }
    }
  }
  const json = JSON.stringify(value) ?? '';
  if (Buffer.byteLength(json) > MAX_BYTES) blocked();
  originals.add(json);
  originals.add(values.reverse().join('\n'));
  const all = new Set<string>(),
    folded = new Set<string>(),
    controlText = new Set<string>();
  const queue: { text: string; layers: number; base64: number }[] = [];
  let scanBytes = 0;
  const add = (text: string, layers: number, base64: number): void => {
    const normalized = text.normalize('NFKC');
    const variants = new Set([
      normalized,
      normalized.replace(/\p{Default_Ignorable_Code_Point}/gu, ''),
    ]);
    if (/\p{White_Space}/u.test(normalized)) {
      const compact = normalized
        .replace(/\p{White_Space}+/gu, '')
        .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
      folded.add(compact);
      variants.add(compact);
    }
    for (const candidate of variants) {
      // Base64-looking prose can decode to valid UTF-8 binary garbage. It is
      // still scanned for secrets, PII and instructions, but is not active text.
      // Actual input/escape-decoded controls and terminal/bidi payloads remain
      // active. Origin information is additive: decoding cannot downgrade raw text.
      const chars = [...candidate];
      const controls = chars.some(asciiControl);
      const critical = chars.some(criticalControl);
      const printable = chars.filter(
        (c) => c.codePointAt(0)! >= 32 || [9, 10, 13].includes(c.codePointAt(0)!),
      ).length;
      if (!base64 || !controls || critical || printable / Math.max(1, chars.length) >= 0.9)
        controlText.add(candidate);
      if (all.has(candidate)) continue;
      scanBytes += Buffer.byteLength(candidate);
      if (scanBytes > MAX_SCAN_BYTES || all.size >= MAX_VARIANTS) blocked();
      all.add(candidate);
      queue.push({ text: candidate, layers, base64 });
    }
  };
  for (const original of originals) {
    add(original, 0, 0);
    if (/\p{White_Space}/u.test(original)) {
      const compact = original
        .replace(/\p{White_Space}+/gu, '')
        .normalize('NFKC')
        .replace(/\p{Default_Ignorable_Code_Point}/gu, '');
      folded.add(compact);
      add(compact, 0, 0);
    }
  }
  while (queue.length) {
    const current = queue.shift()!;
    const decoded = decodeText(current.text);
    if (decoded !== current.text) {
      if (current.layers >= MAX_LAYERS) blocked();
      add(decoded, current.layers + 1, current.base64);
    }
    for (const atom of current.text.match(/[A-Za-z0-9+/_-]{8,}={0,2}/g) ?? []) {
      const canonical = atom.replaceAll('-', '+').replaceAll('_', '/');
      const padded = canonical + '='.repeat((4 - (canonical.length % 4)) % 4);
      const buffer = Buffer.from(padded, 'base64');
      if (buffer.length < 6 || buffer.toString('base64') !== padded) continue;
      const text = buffer.toString('utf8');
      if (!Buffer.from(text).equals(buffer) || all.has(text)) continue;
      if (current.base64 >= 4) blocked();
      add(text, current.layers, current.base64 + 1);
      if ([...text].some(asciiControl)) {
        if (current.layers >= MAX_LAYERS) blocked();
        // Padding binary controls must never conceal actual instructions or keys.
        add(
          [...text].filter((c) => !asciiControl(c)).join(''),
          current.layers + 1,
          current.base64 + 1,
        );
        add(
          [...text].map((c) => (asciiControl(c) ? ' ' : c)).join(''),
          current.layers + 1,
          current.base64 + 1,
        );
      }
    }
  }
  return { all, folded, controlText };
}
