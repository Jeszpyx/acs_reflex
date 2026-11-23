/**
 * Minimal XML tree for ISAPI (stage2 plan, «Транспорт ISAPI», XML) — no
 * dependencies (ban №2).
 *
 * What it is for: the XML-only resources of the terminal (`deviceInfo`,
 * `time`, `Network/*`, `Door/param`, capabilities, `ResponseStatus` — recon
 * В1). Settings are applied read-modify-write (plan, «Настройки»): read the
 * object, change the managed fields, send the whole object back. So the tree
 * keeps everything it does not understand — unknown elements, attributes,
 * `xmlns`, order — and `serializeXml` puts it back.
 *
 * What it refuses by construction:
 * - any `<!DOCTYPE …>` / `<!ENTITY …>`: no DTD means no external or expanding
 *   entities (XXE, "billion laughs") — there is simply no code that could
 *   resolve them;
 * - entities other than the five predefined ones and numeric references;
 * - input over the size, depth and node limits.
 *
 * Namespaces are ignored: lookups go by local name (`child('statusCode')`
 * finds `<statusCode>` and `<hik:statusCode>` alike), while names and `xmlns`
 * attributes are kept as written for the round trip. ISAPI puts the same
 * elements under two different default namespaces (`isapi.org/ver20` and
 * `hikvision.com/ver10`, recon samples), so matching by namespace would only
 * add ways to miss.
 */

export type XmlLimits = {
  /** UTF-8 bytes (or UTF-16 code units for string input — close enough for a bound). */
  maxBytes: number;
  maxDepth: number;
  /** Elements + text nodes. */
  maxNodes: number;
};

export const DEFAULT_XML_LIMITS: XmlLimits = {
  // Same bound as the transport's response limit (ADR-0012, п. 8): the largest
  // XML the terminal sends is a capabilities document of tens of KB.
  maxBytes: 2 * 1024 * 1024,
  // Recon samples nest at most 4–5 levels; 32 is far above and still stops a
  // pathological `<a><a><a>…` from building a deep tree.
  maxDepth: 32,
  maxNodes: 100_000,
};

export type XmlErrorReason =
  | 'tooLarge'
  | 'tooDeep'
  | 'tooManyNodes'
  | 'encoding'
  | 'doctype'
  | 'entity'
  | 'syntax'
  | 'mismatchedTag'
  | 'noRoot'
  | 'invalidName'
  | 'invalidChar';

/**
 * Parse or build failure. The message is for the developer and never quotes
 * the input: a device body may carry a pin (`UserInfo/Search`) or a
 * `superPassword` (`Door/param`) — AGENTS.md, «Устройства», п. 1. Only the
 * reason and the offset are reported.
 */
export class XmlError extends Error {
  constructor(
    readonly reason: XmlErrorReason,
    readonly offset?: number,
  ) {
    super(offset === undefined ? `XML: ${reason}` : `XML: ${reason} at offset ${offset}`);
    this.name = 'XmlError';
  }
}

export type XmlAttribute = { name: string; value: string };

/** A child is an element or a text run (entities already decoded). */
export type XmlNode = XmlElement | string;

export class XmlElement {
  constructor(
    /** As written, with a prefix if there was one. */
    public name: string,
    public attributes: XmlAttribute[] = [],
    public children: XmlNode[] = [],
  ) {}

  /** Name without a namespace prefix. */
  get localName(): string {
    return localName(this.name);
  }

  /** Child elements only, in document order. */
  get elements(): XmlElement[] {
    return this.children.filter((node): node is XmlElement => typeof node !== 'string');
  }

  /** First child element with this local name. */
  child(name: string): XmlElement | undefined {
    for (const node of this.children) {
      if (typeof node !== 'string' && node.localName === name) return node;
    }
    return undefined;
  }

  /** All child elements with this local name (`<NTPServer>` lists and the like). */
  childrenNamed(name: string): XmlElement[] {
    return this.elements.filter((element) => element.localName === name);
  }

  /** Concatenated direct text, untrimmed; `''` for `<a/>` and `<a></a>`. */
  get text(): string {
    let out = '';
    for (const node of this.children) if (typeof node === 'string') out += node;
    return out;
  }

  /**
   * Replaces the content with a single text run — the "modify" of
   * read-modify-write. Child elements, if any, are dropped: a leaf field is
   * what gets set.
   */
  setText(value: string): void {
    this.children = value === '' ? [] : [value];
  }

  /** Text of the first child with this local name, `undefined` if there is no such child. */
  childText(name: string): string | undefined {
    return this.child(name)?.text;
  }

  /** Attribute by local name (`opt`, `min`, `max` of capabilities). */
  attribute(name: string): string | undefined {
    return this.attributes.find((attribute) => localName(attribute.name) === name)?.value;
  }
}

function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

// ---------------------------------------------------------------- parsing

const PREDEFINED_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

// XML 1.0 names, ASCII part plus everything non-ASCII — the terminal only
// uses ASCII names; being lax above U+007F costs nothing here.
const NAME_START = /[A-Za-z_:\u0080-￿]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-\u0080-￿]/;
const NAME = /^[A-Za-z_:\u0080-￿][A-Za-z0-9_:.\-\u0080-￿]*$/;

/** Characters XML 1.0 allows in a document (C0 controls other than tab/LF/CR are not). */
function isXmlChar(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function isSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
}

/**
 * Parses a whole document and returns its root element. Bytes are decoded as
 * UTF-8 strictly (a broken sequence is an error, not U+FFFD); a BOM is skipped.
 *
 * Whitespace-only text between child elements is dropped (it is indentation);
 * the text of a leaf is kept exactly, so `<doorName> </doorName>` survives the
 * round trip. Comments and processing instructions are skipped.
 */
export function parseXml(input: string | Uint8Array, limits: Partial<XmlLimits> = {}): XmlElement {
  const { maxBytes, maxDepth, maxNodes } = { ...DEFAULT_XML_LIMITS, ...limits };
  const size = typeof input === 'string' ? input.length : input.byteLength;
  if (size > maxBytes) throw new XmlError('tooLarge');

  let source: string;
  if (typeof input === 'string') {
    source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  } else {
    try {
      // `fatal` — a broken sequence fails instead of turning into U+FFFD; the BOM is skipped by default.
      source = new TextDecoder('utf-8', { fatal: true }).decode(input);
    } catch {
      throw new XmlError('encoding');
    }
  }
  return new Parser(source, maxDepth, maxNodes).document();
}

class Parser {
  private pos = 0;
  private nodes = 0;

  constructor(
    private readonly src: string,
    private readonly maxDepth: number,
    private readonly maxNodes: number,
  ) {}

  document(): XmlElement {
    this.misc();
    if (this.src[this.pos] !== '<') throw new XmlError('noRoot', this.pos);
    const root = this.element(1);
    this.misc();
    if (this.pos < this.src.length) throw new XmlError('syntax', this.pos);
    return root;
  }

  /** Whitespace, comments, PIs (the `<?xml …?>` declaration among them) outside the root. */
  private misc(): void {
    for (;;) {
      while (isSpace(this.src[this.pos])) this.pos++;
      if (this.startsWith('<?')) this.skipPast('?>');
      else if (this.startsWith('<!--')) this.skipPast('-->');
      else if (this.startsWith('<!')) this.declaration();
      else return;
    }
  }

  /** Any `<!…>` that is not a comment or CDATA: DOCTYPE, ENTITY, ELEMENT… — never processed. */
  private declaration(): never {
    const upper = this.src.slice(this.pos, this.pos + 9).toUpperCase();
    throw new XmlError(upper.startsWith('<!DOCTYPE') ? 'doctype' : 'entity', this.pos);
  }

  private element(depth: number): XmlElement {
    if (depth > this.maxDepth) throw new XmlError('tooDeep', this.pos);
    this.countNode();
    this.pos++; // '<'
    const name = this.name();
    const attributes = this.attributes();
    const element = new XmlElement(name, attributes);

    if (this.startsWith('/>')) {
      this.pos += 2;
      return element;
    }
    if (this.src[this.pos] !== '>') throw new XmlError('syntax', this.pos);
    this.pos++;

    let text = '';
    const flushText = () => {
      if (text === '') return;
      this.countNode();
      element.children.push(text);
      text = '';
    };

    for (;;) {
      if (this.pos >= this.src.length) throw new XmlError('mismatchedTag', this.pos);
      const ch = this.src[this.pos];
      if (ch === '<') {
        if (this.startsWith('</')) {
          flushText();
          this.pos += 2;
          const closing = this.name();
          while (isSpace(this.src[this.pos])) this.pos++;
          if (this.src[this.pos] !== '>' || closing !== name) throw new XmlError('mismatchedTag', this.pos);
          this.pos++;
          dropIndentation(element);
          return element;
        }
        if (this.startsWith('<!--')) {
          this.skipPast('-->');
        } else if (this.startsWith('<![CDATA[')) {
          const end = this.src.indexOf(']]>', this.pos + 9);
          if (end === -1) throw new XmlError('syntax', this.pos);
          text += this.checkChars(this.src.slice(this.pos + 9, end), this.pos + 9);
          this.pos = end + 3;
        } else if (this.startsWith('<!')) {
          this.declaration();
        } else if (this.startsWith('<?')) {
          this.skipPast('?>');
        } else {
          flushText();
          element.children.push(this.element(depth + 1));
        }
      } else if (ch === '&') {
        text += this.reference();
      } else {
        const next = this.nextMarkup(this.pos);
        text += this.checkChars(this.src.slice(this.pos, next), this.pos);
        this.pos = next;
      }
    }
  }

  private attributes(): XmlAttribute[] {
    const attributes: XmlAttribute[] = [];
    for (;;) {
      const before = this.pos;
      while (isSpace(this.src[this.pos])) this.pos++;
      const ch = this.src[this.pos];
      if (ch === '>' || ch === '/' || ch === undefined) return attributes;
      if (this.pos === before) throw new XmlError('syntax', this.pos); // attributes are space-separated
      const name = this.name();
      while (isSpace(this.src[this.pos])) this.pos++;
      if (this.src[this.pos] !== '=') throw new XmlError('syntax', this.pos);
      this.pos++;
      while (isSpace(this.src[this.pos])) this.pos++;
      const quote = this.src[this.pos];
      if (quote !== '"' && quote !== "'") throw new XmlError('syntax', this.pos);
      this.pos++;
      let value = '';
      for (;;) {
        const c = this.src[this.pos];
        if (c === undefined || c === '<') throw new XmlError('syntax', this.pos);
        if (c === quote) break;
        if (c === '&') {
          value += this.reference();
        } else {
          this.checkChar(c.codePointAt(0)!, this.pos);
          value += c;
          this.pos++;
        }
      }
      this.pos++;
      if (attributes.some((attribute) => attribute.name === name)) throw new XmlError('syntax', this.pos);
      attributes.push({ name, value });
    }
  }

  private name(): string {
    const start = this.pos;
    if (!NAME_START.test(this.src[this.pos] ?? '')) throw new XmlError('invalidName', this.pos);
    this.pos++;
    while (NAME_CHAR.test(this.src[this.pos] ?? '')) this.pos++;
    return this.src.slice(start, this.pos);
  }

  /** `&lt;` and the other four, `&#NN;`, `&#xHH;` — nothing else (no DTD, so no other entity can exist). */
  private reference(): string {
    const end = this.src.indexOf(';', this.pos);
    // Longest legal reference is `&#x10FFFF;` — 10 characters.
    if (end === -1 || end - this.pos > 10) throw new XmlError('entity', this.pos);
    const body = this.src.slice(this.pos + 1, end);
    let value: string | undefined;
    if (body.startsWith('#x')) {
      value = /^#x[0-9A-Fa-f]{1,6}$/.test(body) ? this.codePoint(parseInt(body.slice(2), 16)) : undefined;
    } else if (body.startsWith('#')) {
      value = /^#[0-9]{1,7}$/.test(body) ? this.codePoint(parseInt(body.slice(1), 10)) : undefined;
    } else {
      value = PREDEFINED_ENTITIES[body];
    }
    if (value === undefined) throw new XmlError('entity', this.pos);
    this.pos = end + 1;
    return value;
  }

  private codePoint(code: number): string {
    this.checkChar(code, this.pos);
    return String.fromCodePoint(code);
  }

  private checkChar(code: number, offset: number): void {
    if (!isXmlChar(code)) throw new XmlError('invalidChar', offset);
  }

  private checkChars(text: string, offset: number): string {
    for (let i = 0; i < text.length; i++) {
      const code = text.codePointAt(i)!;
      this.checkChar(code, offset + i);
      if (code > 0xffff) i++;
    }
    return text;
  }

  private nextMarkup(from: number): number {
    for (let i = from; i < this.src.length; i++) {
      const c = this.src[i];
      if (c === '<' || c === '&') return i;
    }
    return this.src.length;
  }

  private countNode(): void {
    if (++this.nodes > this.maxNodes) throw new XmlError('tooManyNodes', this.pos);
  }

  private startsWith(token: string): boolean {
    return this.src.startsWith(token, this.pos);
  }

  private skipPast(token: string): void {
    const end = this.src.indexOf(token, this.pos + 2);
    if (end === -1) throw new XmlError('syntax', this.pos);
    this.pos = end + token.length;
  }
}

/** In an element with child elements, whitespace-only text is indentation, not data. */
function dropIndentation(element: XmlElement): void {
  if (!element.children.some((node) => typeof node !== 'string')) return;
  element.children = element.children.filter((node) => typeof node !== 'string' || node.trim() !== '');
}

// ---------------------------------------------------------------- building

export type SerializeOptions = {
  /** Prepend `<?xml version="1.0" encoding="UTF-8"?>` (the terminal sends it and accepts both). */
  declaration?: boolean;
};

/**
 * Builds the document text. Escapes `&`, `<`, `>` in text and also `"` in
 * attributes; a character XML cannot carry (C0 control, lone surrogate) or an
 * invalid name is an `XmlError` rather than a document the device would
 * reject with a misleading `badXmlContent`.
 */
export function serializeXml(root: XmlElement, options: SerializeOptions = {}): string {
  const head = options.declaration === false ? '' : '<?xml version="1.0" encoding="UTF-8"?>\n';
  return head + serializeElement(root);
}

function serializeElement(element: XmlElement): string {
  if (!NAME.test(element.name)) throw new XmlError('invalidName');
  let out = `<${element.name}`;
  for (const attribute of element.attributes) {
    if (!NAME.test(attribute.name)) throw new XmlError('invalidName');
    out += ` ${attribute.name}="${escape(attribute.value, true)}"`;
  }
  // `<a></a>`, not `<a/>`: that is the form the terminal itself sends for empty fields.
  out += '>';
  for (const node of element.children) {
    out += typeof node === 'string' ? escape(node, false) : serializeElement(node);
  }
  return `${out}</${element.name}>`;
}

function escape(value: string, attribute: boolean): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.codePointAt(i)!;
    if (!isXmlChar(code)) throw new XmlError('invalidChar');
    const ch = String.fromCodePoint(code);
    if (code > 0xffff) i++;
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (attribute && ch === '"') out += '&quot;';
    // Literal newlines and tabs in an attribute are normalized to spaces by
    // any XML reader — keep them as references.
    else if (attribute && (ch === '\n' || ch === '\r' || ch === '\t')) out += `&#${code};`;
    else if (!attribute && ch === '\r') out += '&#13;';
    else out += ch;
  }
  return out;
}

/** Convenience for building request bodies: `el('Time', [el('timeMode', 'manual')])`. */
export function el(name: string, content: string | XmlNode[] = [], attributes: XmlAttribute[] = []): XmlElement {
  return new XmlElement(name, attributes, typeof content === 'string' ? (content === '' ? [] : [content]) : content);
}
