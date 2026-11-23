import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  MultipartError,
  MultipartParser,
  type MultipartOptions,
  type MultipartPart,
  multipartBoundary,
  parseMultipart,
  readMultipart,
} from './multipart';

// Samples captured from the live terminal on step 85 (docs/iflow/recon/…).
const RECON = new URL('../../../../../../docs/iflow/recon/F-KD-3323PMC-V4.48.40/', import.meta.url);
const sample = (path: string) => readFileSync(fileURLToPath(new URL(path, RECON)));

const BOUNDARY = 'MIME_boundary';
const OPTIONS: MultipartOptions = { boundary: BOUNDARY };
const enc = new TextEncoder();
const dec = new TextDecoder();

type RecordedPart = { headers: string[]; body: Uint8Array };

/**
 * The recon kept each part of a stream (body file) and its headers (log
 * table row), not the raw bytes. The stream is put back the way the terminal
 * writes it: delimiter, headers, blank line, body, CRLF. Part bodies were
 * re-formatted by the sanitizer, so `Content-Length` is recomputed.
 */
function recordedStream(mode: 'subscribe' | 'alert'): RecordedPart[] {
  const log = dec.decode(sample(`stream-${mode}.log.md`));
  const rows = [...log.matchAll(/^\| [\d.]+ \| (.+?) \| .+ \|$/gm)].map((m) => m[1]!);
  const files = rows.map((_, i) => {
    const base = `stream/${mode}-part-${String(i + 1).padStart(3, '0')}`;
    try {
      return sample(`${base}.json`);
    } catch {
      return sample(`${base}.xml`);
    }
  });
  return rows.map((row, i) => {
    let body: Uint8Array = files[i]!;
    // Raw XML parts were saved with the CRLF before the next delimiter.
    if (body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) body = body.subarray(0, -2);
    const headers = row
      .split(/; (?=Content-[A-Za-z]+:)/)
      .map((h) => (h.startsWith('Content-Length:') ? `Content-Length: ${body.length}` : h));
    return { headers, body };
  });
}

function serialize(parts: RecordedPart[], opts: { leadingCrlf?: boolean; close?: boolean; lengths?: boolean } = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  if (opts.leadingCrlf) chunks.push(enc.encode('\r\n'));
  for (const part of parts) {
    const headers = opts.lengths === false ? part.headers.filter((h) => !h.startsWith('Content-Length:')) : part.headers;
    chunks.push(enc.encode(`--${BOUNDARY}\r\n${headers.join('\r\n')}\r\n\r\n`), part.body, enc.encode('\r\n'));
  }
  if (opts.close) chunks.push(enc.encode(`--${BOUNDARY}--\r\n`));
  return concat(chunks);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** Deterministic PRNG (mulberry32): a failing slicing can be replayed by seed. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sliceRandomly(bytes: Uint8Array, seed: number, maxChunk: number): Uint8Array[] {
  const next = random(seed);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + Math.floor(next() * maxChunk);
    // A fresh buffer per chunk, as `fetch` gives: the parser must not rely on views of one array.
    chunks.push(bytes.slice(at, at + size));
    at += size;
  }
  return chunks;
}

function parseChunks(chunks: Uint8Array[], options: MultipartOptions = OPTIONS): MultipartPart[] {
  const parser = new MultipartParser(options);
  return [...chunks.flatMap((c) => parser.push(c)), ...parser.end()];
}

/** What a consumer sees, in a form `toEqual` compares well. */
const view = (parts: MultipartPart[]) =>
  parts.map((p) => ({ name: p.name, type: p.contentType, size: p.size, skipped: p.skipped, text: p.body && dec.decode(p.body) }));

describe('recorded subscribeEvent stream (recon В5)', () => {
  const recorded = recordedStream('subscribe');
  const expected = recorded.map((p) => dec.decode(p.body));

  test('every part comes out whole, in order', () => {
    const parts = parseMultipart(serialize(recorded), OPTIONS);
    expect(parts.map((p) => p.body && dec.decode(p.body))).toEqual(expected);
    expect(parts.every((p) => p.skipped === null)).toBe(true);
  });

  test('the first part is SubscribeEventResponse (XML), then JSON events and heartbeats', () => {
    const parts = parseMultipart(serialize(recorded), OPTIONS);
    expect(parts[0]!.contentType).toBe('application/xml');
    expect(dec.decode(parts[0]!.body!)).toContain('<SubscribeEventResponse>');
    const events = parts.filter((p) => p.name === 'AccessControllerEvent');
    // 57 parts in the log: the subscription answer, 2 heartbeats, 54 events.
    expect(events.length).toBe(54);
    for (const event of events) {
      expect(JSON.parse(dec.decode(event.body!)).AccessControllerEvent.serialNo).toBeNumber();
    }
    const heartbeats = parts.filter((p) => p.name === undefined && p.contentType === 'application/json');
    expect(heartbeats.map((p) => JSON.parse(dec.decode(p.body!)).eventType)).toEqual(['heartBeat', 'heartBeat']);
  });

  test('random slicing gives the same parts as one chunk', () => {
    const bytes = serialize(recorded);
    const whole = view(parseMultipart(bytes, OPTIONS));
    for (let seed = 1; seed <= 200; seed++) {
      // Small chunks cut every delimiter and header; large ones hold several parts.
      const maxChunk = seed % 4 === 0 ? 3 : seed % 4 === 1 ? 40 : seed % 4 === 2 ? 700 : 5000;
      expect({ seed, parts: view(parseChunks(sliceRandomly(bytes, seed, maxChunk))) }).toEqual({ seed, parts: whole });
    }
  });

  test('byte by byte', () => {
    const bytes = serialize(recorded);
    const chunks = Array.from(bytes, (b) => Uint8Array.of(b));
    expect(view(parseChunks(chunks))).toEqual(view(parseMultipart(bytes, OPTIONS)));
  });

  test('without Content-Length (read to the delimiter), sliced randomly', () => {
    const bytes = serialize(recorded, { lengths: false });
    for (let seed = 1; seed <= 50; seed++) {
      const parts = parseChunks(sliceRandomly(bytes, seed, seed % 2 ? 7 : 900));
      expect(parts.map((p) => p.body && dec.decode(p.body))).toEqual(expected);
    }
  });

  test('a leading CRLF before the first delimiter is skipped', () => {
    const parts = parseMultipart(serialize(recorded, { leadingCrlf: true }), OPTIONS);
    expect(parts.length).toBe(recorded.length);
  });
});

describe('recorded alertStream (recon В5)', () => {
  test('173 parts, sliced randomly', () => {
    const recorded = recordedStream('alert');
    const bytes = serialize(recorded);
    const expected = recorded.map((p) => dec.decode(p.body));
    expect(recorded.length).toBe(173);
    for (let seed = 1; seed <= 30; seed++) {
      const parts = parseChunks(sliceRandomly(bytes, seed, 1 + (seed % 5) * 300));
      expect(parts.map((p) => p.body && dec.decode(p.body))).toEqual(expected);
    }
  });
});

describe('when a part is emitted', () => {
  const part = (body: string, length = true) =>
    enc.encode(
      `--${BOUNDARY}\r\nContent-Type: application/json\r\n${length ? `Content-Length: ${enc.encode(body).length}\r\n` : ''}\r\n${body}\r\n`,
    );

  test('with Content-Length — as soon as its last byte arrives, not with the next delimiter', () => {
    // A stream event must not wait for the next part — up to a heartbeat (10–18 s).
    const parser = new MultipartParser(OPTIONS);
    const bytes = part('{"a":1}');
    const withoutTrailingCrlf = bytes.subarray(0, -2);
    expect(parser.push(withoutTrailingCrlf.subarray(0, -1))).toEqual([]);
    expect(view(parser.push(withoutTrailingCrlf.subarray(-1)))).toEqual([
      { name: undefined, type: 'application/json', size: 7, skipped: null, text: '{"a":1}' },
    ]);
  });

  test('without Content-Length — at the next delimiter', () => {
    const parser = new MultipartParser(OPTIONS);
    expect(parser.push(part('{"a":1}', false))).toEqual([]);
    expect(view(parser.push(part('{"b":2}', false)))).toEqual([
      { name: undefined, type: 'application/json', size: 7, skipped: null, text: '{"a":1}' },
    ]);
  });

  test('the closing delimiter is not required: the last part comes out at the end of input', () => {
    const parser = new MultipartParser(OPTIONS);
    expect(parser.push(part('{"a":1}', false))).toEqual([]);
    expect(parser.end().map((p) => dec.decode(p.body!))).toEqual(['{"a":1}']);
  });

  test('input cut inside the next delimiter: the cut delimiter is not body', () => {
    const cuts = ['\r', '\r\n', '\r\n-', '\r\n--MIME_', '\r\n--MIME_boundary', '\r\n--MIME_boundary \t', '\r\n--MIME_boundary\r'];
    for (const cut of cuts) {
      const bytes = concat([enc.encode(`--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\nhello`), enc.encode(cut)]);
      expect({ cut, text: parseMultipart(bytes, OPTIONS).map((p) => dec.decode(p.body!)) }).toEqual({ cut, text: ['hello'] });
    }
  });

  test('a counted part cut short is reported as truncated, without a body', () => {
    const bytes = enc.encode(`--${BOUNDARY}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"serialNo":`);
    expect(view(parseMultipart(bytes, OPTIONS))).toEqual([
      { name: undefined, type: 'application/json', size: 12, skipped: 'truncated', text: null },
    ]);
  });

  test('input cut between parts or inside headers gives nothing extra', () => {
    for (const tail of ['', `--${BOUNDARY}`, `--${BOUNDARY}\r\n`, `--${BOUNDARY}\r\nContent-Type: appl`]) {
      const bytes = concat([part('{"a":1}'), enc.encode(tail)]);
      expect(parseMultipart(bytes, OPTIONS).length).toBe(1);
    }
  });

  test('the closing delimiter ends parsing; the epilogue is ignored', () => {
    const parser = new MultipartParser(OPTIONS);
    const parts = parser.push(concat([part('{"a":1}'), enc.encode(`--${BOUNDARY}--\r\n`), part('{"b":2}')]));
    expect(parts.map((p) => dec.decode(p.body!))).toEqual(['{"a":1}']);
    expect(parser.done).toBe(true);
    expect(parser.push(part('{"c":3}'))).toEqual([]);
  });

  test('an empty body and an empty header block are parts too', () => {
    const bytes = enc.encode(`--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\n\r\n--${BOUNDARY}\r\n\r\nraw\r\n--${BOUNDARY}--`);
    expect(view(parseMultipart(bytes, { ...OPTIONS, keep: () => true }))).toEqual([
      { name: undefined, type: 'text/plain', size: 0, skipped: null, text: '' },
      { name: undefined, type: undefined, size: 3, skipped: null, text: 'raw' },
    ]);
  });

  test('bare LF line breaks and transport padding after the delimiter are accepted', () => {
    const bytes = enc.encode(`--${BOUNDARY}  \nContent-Type: text/plain\n\nfirst\n--${BOUNDARY}\t\nContent-Type: text/plain\n\nsecond\n--${BOUNDARY}--`);
    expect(parseMultipart(bytes, OPTIONS).map((p) => dec.decode(p.body!))).toEqual(['first', 'second']);
  });
});

describe('CaptureFaceData answer (recon В16)', () => {
  // Shape from capture-face.log.md: an envelope part whose body is the inner
  // parts with the same boundary, written right after the blank line.
  const xml = sample('capture/face-part-2.xml').subarray(0, -2);
  const jpeg = new Uint8Array(10840);
  for (let i = 0; i < jpeg.length; i++) jpeg[i] = (i * 31 + 7) & 0xff;
  // The short boundary inside the picture: must not split it.
  jpeg.set(enc.encode(`\r\n--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\n`), 5000);
  const answer = concat([
    enc.encode(`--${BOUNDARY}\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\nContent-Length: 10973\r\n\r\n`),
    enc.encode(`--${BOUNDARY}\r\nContent-Type: application/xml; charset="UTF-8"\r\nContent-Length: ${xml.length}\r\n\r\n`),
    xml,
    enc.encode(`\r\n--${BOUNDARY}\r\nContent-Disposition: form-data; name="FaceData"; filename="FaceData.jpg"\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
    jpeg,
    enc.encode(`\r\n--${BOUNDARY}--\r\n`),
  ]);

  test('the envelope is transparent; the picture is only counted by default', () => {
    expect(view(parseMultipart(answer, OPTIONS))).toEqual([
      { name: undefined, type: 'application/xml', size: xml.length, skipped: null, text: dec.decode(xml) },
      { name: 'FaceData', type: 'image/jpeg', size: 10840, skipped: 'notKept', text: null },
    ]);
  });

  test('a caller that keeps the picture gets it byte for byte, however sliced', () => {
    const options: MultipartOptions = { ...OPTIONS, keep: () => true, limits: { maxPartBytes: 100 * 1024 } };
    for (let seed = 1; seed <= 20; seed++) {
      const parts = parseChunks(sliceRandomly(answer, seed, seed % 2 ? 50 : 4000), options);
      expect(parts.map((p) => p.filename)).toEqual([undefined, 'FaceData.jpg']);
      expect(parts[1]!.body).toEqual(jpeg);
    }
  });

  test('a binary part without Content-Length is scanned, and the boundary text inside it does not end it', () => {
    const bytes = concat([
      enc.encode(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\n\r\n`),
      // `\r\n--MIME_boundaryX`: the boundary followed by something else is data.
      enc.encode(`abc\r\n--${BOUNDARY}X def`),
      enc.encode(`\r\n--${BOUNDARY}--`),
    ]);
    expect(view(parseMultipart(bytes, { ...OPTIONS, keep: () => true }))).toEqual([
      { name: undefined, type: 'image/jpeg', size: 25, skipped: null, text: `abc\r\n--${BOUNDARY}X def` },
    ]);
  });
});

describe('limits and broken input', () => {
  const limits = { maxPartBytes: 1024, maxHeaderBytes: 256, maxJunkBytes: 512 };

  test('a kept part declared over the limit is skipped, not buffered; the next part is fine', () => {
    const big = 'x'.repeat(5000);
    const bytes = enc.encode(
      `--${BOUNDARY}\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n${big}\r\n` +
        `--${BOUNDARY}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}\r\n`,
    );
    expect(view(parseMultipart(bytes, { ...OPTIONS, limits }))).toEqual([
      { name: undefined, type: 'application/json', size: 5000, skipped: 'tooLarge', text: null },
      { name: undefined, type: 'application/json', size: 2, skipped: null, text: '{}' },
    ]);
  });

  test('a kept part without Content-Length that grows over the limit is dropped midway', () => {
    const bytes = enc.encode(`--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\n${'y'.repeat(3000)}\r\n--${BOUNDARY}\r\nContent-Type: text/plain\r\n\r\nok\r\n--${BOUNDARY}--`);
    for (let seed = 1; seed <= 10; seed++) {
      expect(view(parseChunks(sliceRandomly(bytes, seed, 100), { ...OPTIONS, limits }))).toEqual([
        { name: undefined, type: 'text/plain', size: 3000, skipped: 'tooLarge', text: null },
        { name: undefined, type: 'text/plain', size: 2, skipped: null, text: 'ok' },
      ]);
    }
  });

  test('a huge binary part passes through without being buffered', () => {
    const parser = new MultipartParser(OPTIONS);
    const size = 64 * 1024 * 1024;
    parser.push(enc.encode(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${size}\r\n\r\n`));
    const chunk = new Uint8Array(1024 * 1024);
    const parts: MultipartPart[] = [];
    for (let sent = 0; sent < size; sent += chunk.length) parts.push(...parser.push(chunk));
    parts.push(...parser.push(enc.encode(`\r\n--${BOUNDARY}--`)));
    expect(view(parts)).toEqual([{ name: undefined, type: 'image/jpeg', size, skipped: 'notKept', text: null }]);
  });

  test('a header block over the limit is an error', () => {
    const bytes = enc.encode(`--${BOUNDARY}\r\nX-Junk: ${'z'.repeat(1000)}\r\n\r\nbody`);
    expect(() => parseMultipart(bytes, { ...OPTIONS, limits })).toThrow(MultipartError);
    // Also when the header block never ends.
    const parser = new MultipartParser({ ...OPTIONS, limits });
    parser.push(enc.encode(`--${BOUNDARY}\r\n`));
    expect(() => {
      for (let i = 0; i < 100; i++) parser.push(enc.encode('X-Junk: zzzzzzzz\r\n'));
    }).toThrow(MultipartError);
  });

  test('no delimiter within the junk limit is an error (not a multipart stream)', () => {
    const html = enc.encode(`<html>${'nope '.repeat(200)}</html>`);
    expect(() => parseChunks(sliceRandomly(html, 1, 30), { ...OPTIONS, limits })).toThrow(MultipartError);
    // Junk after a counted body is bounded too.
    const bytes = enc.encode(`--${BOUNDARY}\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok${'#'.repeat(2000)}`);
    expect(() => parseMultipart(bytes, { ...OPTIONS, limits })).toThrow(MultipartError);
  });

  test('errors never quote the input', () => {
    // A stream part may carry a pin (UserInfo bodies) — AGENTS.md, «Устройства», п. 1.
    const secret = 'pin-7391';
    const inputs = [
      enc.encode(`${secret} `.repeat(200)),
      enc.encode(`--${BOUNDARY}\r\nX-Pin: ${secret.repeat(100)}\r\n\r\n`),
      enc.encode(`--${BOUNDARY}\r\nContent-Length: 1\r\n\r\nx${secret.repeat(100)}`),
    ];
    for (const input of inputs) {
      try {
        parseMultipart(input, { ...OPTIONS, limits });
        throw new Error('expected a MultipartError');
      } catch (error) {
        expect(error).toBeInstanceOf(MultipartError);
        expect((error as Error).message).not.toContain(secret);
        expect((error as Error).message).toMatch(/^multipart: \w+ at offset \d+$/);
      }
    }
  });

  test('an invalid boundary is refused', () => {
    for (const boundary of ['', 'a'.repeat(71), 'with space at end ', 'bad"quote', 'non-ascii-ё']) {
      expect(() => new MultipartParser({ boundary })).toThrow(MultipartError);
    }
    expect(() => new MultipartParser({ boundary: 'a'.repeat(70) })).not.toThrow();
  });

  test('push after end is a programming error', () => {
    const parser = new MultipartParser(OPTIONS);
    parser.end();
    expect(() => parser.push(new Uint8Array(1))).toThrow(MultipartError);
  });

  test('a Content-Length that is not a number is ignored: the part is read to the delimiter', () => {
    const bytes = enc.encode(`--${BOUNDARY}\r\nContent-Type: text/plain\r\nContent-Length: 5x\r\n\r\nhello world\r\n--${BOUNDARY}--`);
    expect(parseMultipart(bytes, OPTIONS).map((p) => [p.contentLength, dec.decode(p.body!)])).toEqual([[undefined, 'hello world']]);
  });
});

describe('multipartBoundary', () => {
  test('from the Content-Type header', () => {
    expect(multipartBoundary('multipart/mixed; boundary=MIME_boundary')).toBe('MIME_boundary');
    expect(multipartBoundary('multipart/form-data;boundary=MIME_boundary')).toBe('MIME_boundary');
    expect(multipartBoundary('multipart/mixed; charset=utf-8; boundary="a b;c"')).toBe('a b;c');
    expect(multipartBoundary('Multipart/Mixed; BOUNDARY=x')).toBe('x');
    expect(multipartBoundary('application/json')).toBeUndefined();
    expect(multipartBoundary('multipart/mixed; boundary=')).toBeUndefined();
    expect(multipartBoundary(null)).toBeUndefined();
  });
});

describe('readMultipart', () => {
  const recorded = recordedStream('subscribe');

  function streamOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
    let i = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]!);
        else controller.close();
      },
      cancel() {
        onCancel?.();
      },
    });
  }

  test('yields the parts of a ReadableStream as they arrive', async () => {
    const parts: MultipartPart[] = [];
    for await (const part of readMultipart(streamOf(sliceRandomly(serialize(recorded), 7, 300)), OPTIONS)) parts.push(part);
    expect(parts.map((p) => dec.decode(p.body!))).toEqual(recorded.map((p) => dec.decode(p.body)));
  });

  test('a consumer that stops early releases the stream', async () => {
    let cancelled = false;
    const stream = streamOf(sliceRandomly(serialize(recorded), 3, 100), () => {
      cancelled = true;
    });
    for await (const part of readMultipart(stream, OPTIONS)) {
      expect(part.contentType).toBe('application/xml');
      break;
    }
    expect(cancelled).toBe(true);
  });

  test('stops reading at the closing delimiter', async () => {
    let pulled = 0;
    const bytes = serialize(recorded.slice(0, 2), { close: true });
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        // After the real answer: bytes forever, as a socket left open would give.
        controller.enqueue(pulled++ === 0 ? bytes : new Uint8Array(16));
      },
    });
    const parts: MultipartPart[] = [];
    for await (const part of readMultipart(endless, OPTIONS)) parts.push(part);
    expect(parts.length).toBe(2);
    expect(pulled).toBeLessThan(5);
  });
});
