/**
 * Lightweight, KaTeX-free, XSS-safe LaTeX math tokenizer, AST parser, and
 * escaped MathML serializer. Never allows raw HTML passthrough, script tags,
 * href/url injection, or false positives on numeric/currency tokens (`$0.931$`, `~$500`).
 */

export type InlineMathSegment =
  | { kind: 'text'; value: string }
  | { kind: 'math'; tex: string; display: boolean };

export type MathAstNode =
  | { type: 'ident'; value: string }
  | { type: 'number'; value: string }
  | { type: 'op'; value: string }
  | { type: 'text'; value: string }
  | { type: 'frac'; num: MathAstNode[]; den: MathAstNode[] }
  | { type: 'sqrt'; body: MathAstNode[] }
  | { type: 'sup'; base: MathAstNode; exp: MathAstNode[] }
  | { type: 'sub'; base: MathAstNode; sub: MathAstNode[] }
  | { type: 'subsup'; base: MathAstNode; sub: MathAstNode[]; sup: MathAstNode[] }
  | { type: 'group'; children: MathAstNode[] };

const MAX_MATH_CHARS = 512;
const MAX_PARSE_DEPTH = 10;

const SYMBOL_MAP: Record<string, { kind: 'ident' | 'op'; value: string }> = {
  alpha: { kind: 'ident', value: 'α' },
  beta: { kind: 'ident', value: 'β' },
  gamma: { kind: 'ident', value: 'γ' },
  delta: { kind: 'ident', value: 'δ' },
  epsilon: { kind: 'ident', value: 'ε' },
  varepsilon: { kind: 'ident', value: 'ε' },
  zeta: { kind: 'ident', value: 'ζ' },
  eta: { kind: 'ident', value: 'η' },
  theta: { kind: 'ident', value: 'θ' },
  lambda: { kind: 'ident', value: 'λ' },
  mu: { kind: 'ident', value: 'μ' },
  nu: { kind: 'ident', value: 'ν' },
  xi: { kind: 'ident', value: 'ξ' },
  pi: { kind: 'ident', value: 'π' },
  rho: { kind: 'ident', value: 'ρ' },
  sigma: { kind: 'ident', value: 'σ' },
  tau: { kind: 'ident', value: 'τ' },
  phi: { kind: 'ident', value: 'φ' },
  varphi: { kind: 'ident', value: 'φ' },
  chi: { kind: 'ident', value: 'χ' },
  psi: { kind: 'ident', value: 'ψ' },
  omega: { kind: 'ident', value: 'ω' },
  Gamma: { kind: 'ident', value: 'Γ' },
  Delta: { kind: 'ident', value: 'Δ' },
  Theta: { kind: 'ident', value: 'Θ' },
  Lambda: { kind: 'ident', value: 'Λ' },
  Pi: { kind: 'ident', value: 'Π' },
  Sigma: { kind: 'ident', value: 'Σ' },
  Phi: { kind: 'ident', value: 'Φ' },
  Psi: { kind: 'ident', value: 'Ψ' },
  Omega: { kind: 'ident', value: 'Ω' },
  infty: { kind: 'ident', value: '∞' },
  partial: { kind: 'op', value: '∂' },
  nabla: { kind: 'op', value: '∇' },
  sum: { kind: 'op', value: '∑' },
  prod: { kind: 'op', value: '∏' },
  int: { kind: 'op', value: '∫' },
  times: { kind: 'op', value: '×' },
  cdot: { kind: 'op', value: '·' },
  div: { kind: 'op', value: '÷' },
  pm: { kind: 'op', value: '±' },
  mp: { kind: 'op', value: '∓' },
  le: { kind: 'op', value: '≤' },
  leq: { kind: 'op', value: '≤' },
  ge: { kind: 'op', value: '≥' },
  geq: { kind: 'op', value: '≥' },
  ne: { kind: 'op', value: '≠' },
  neq: { kind: 'op', value: '≠' },
  approx: { kind: 'op', value: '≈' },
  equiv: { kind: 'op', value: '≡' },
  propto: { kind: 'op', value: '∝' },
  in: { kind: 'op', value: '∈' },
  notin: { kind: 'op', value: '∉' },
  subset: { kind: 'op', value: '⊂' },
  subseteq: { kind: 'op', value: '⊆' },
  cup: { kind: 'op', value: '∪' },
  cap: { kind: 'op', value: '∩' },
  forall: { kind: 'op', value: '∀' },
  exists: { kind: 'op', value: '∃' },
  to: { kind: 'op', value: '→' },
  rightarrow: { kind: 'op', value: '→' },
  leftarrow: { kind: 'op', value: '←' },
  Rightarrow: { kind: 'op', value: '⇒' },
  leftrightarrow: { kind: 'op', value: '↔' },
  ldots: { kind: 'op', value: '…' },
  cdots: { kind: 'op', value: '⋯' },
  log: { kind: 'op', value: 'log' },
  ln: { kind: 'op', value: 'ln' },
  sin: { kind: 'op', value: 'sin' },
  cos: { kind: 'op', value: 'cos' },
  tan: { kind: 'op', value: 'tan' },
  lim: { kind: 'op', value: 'lim' },
  min: { kind: 'op', value: 'min' },
  max: { kind: 'op', value: 'max' },
  exp: { kind: 'op', value: 'exp' },
};

const BLOCKED_COMMANDS = new Set([
  'href',
  'url',
  'htmlClass',
  'htmlId',
  'htmlStyle',
  'htmlData',
  'class',
  'style',
  'cssId',
  'input',
  'include',
  'def',
  'newcommand',
]);

const PURE_NUMERIC_RE = /^[+-]?(?:\d+(?:[.,]\d+)*|\.\d+)(?:%|[kKmMbB])?$/;
const CURRENCY_OR_HTML_RE = /<\s*\/?\s*[a-zA-Z]|javascript:|vbscript:|data:/i;

function isSafeInlineMathBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed || trimmed.length > MAX_MATH_CHARS) return false;
  if (trimmed.includes('\n')) return false;
  if (/^\s|\s$/.test(body)) return false;
  if (PURE_NUMERIC_RE.test(trimmed)) return false;
  if (CURRENCY_OR_HTML_RE.test(trimmed)) return false;
  return true;
}

/**
 * Splits plain text into literal text segments and safe inline/display math segments.
 * Preserves numeric/currency strings like `$0.931$`, `~$500`, `$100 to $200`, and `\$x$`.
 */
export function tokenizeInlineMath(text: string): InlineMathSegment[] {
  if (!text || !text.includes('$')) return [{ kind: 'text', value: text }];
  const segments: InlineMathSegment[] = [];
  let cursor = 0;
  let i = 0;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments.at(-1);
    if (prev && prev.kind === 'text') prev.value += chunk;
    else segments.push({ kind: 'text', value: chunk });
  };

  while (i < text.length) {
    if (text[i] !== '$') {
      i += 1;
      continue;
    }

    const prevCh = i > 0 ? text[i - 1]! : '';
    if (prevCh === '\\') {
      pushText(text.slice(cursor, i - 1));
      pushText('$');
      cursor = i + 1;
      i += 1;
      continue;
    }

    // Display math: $$...$$
    if (text[i + 1] === '$') {
      const closeIdx = text.indexOf('$$', i + 2);
      if (closeIdx > i + 2) {
        const body = text.slice(i + 2, closeIdx).trim();
        if (body && body.length <= MAX_MATH_CHARS && !CURRENCY_OR_HTML_RE.test(body)) {
          pushText(text.slice(cursor, i));
          segments.push({ kind: 'math', tex: body, display: true });
          cursor = closeIdx + 2;
          i = closeIdx + 2;
          continue;
        }
      }
      i += 2;
      continue;
    }

    // Inline math: $...$
    // Reject currency prefixes like `~$500` or word-attached `$`.
    if (prevCh === '~' || /[A-Za-z0-9]/.test(prevCh)) {
      i += 1;
      continue;
    }
    const nextCh = text[i + 1] ?? '';
    if (!nextCh || /\s/.test(nextCh) || nextCh === '$') {
      i += 1;
      continue;
    }

    let closeIdx = -1;
    for (let j = i + 1; j < text.length; j += 1) {
      if (text[j] === '\\') {
        j += 1;
        continue;
      }
      if (text[j] === '$') {
        closeIdx = j;
        break;
      }
    }
    if (closeIdx <= i + 1) {
      i += 1;
      continue;
    }
    const afterClose = text[closeIdx + 1] ?? '';
    const body = text.slice(i + 1, closeIdx);
    if (/[0-9]/.test(afterClose) || !isSafeInlineMathBody(body)) {
      // Advance past opening `$` only so subsequent valid `$x$` can still parse.
      i += 1;
      continue;
    }

    pushText(text.slice(cursor, i));
    segments.push({ kind: 'math', tex: body, display: false });
    cursor = closeIdx + 1;
    i = closeIdx + 1;
  }

  pushText(text.slice(cursor));
  return segments;
}

class SafeTexParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(depth = 0): MathAstNode[] {
    if (depth > MAX_PARSE_DEPTH) return [{ type: 'text', value: this.input.slice(this.pos) }];
    const nodes: MathAstNode[] = [];
    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (ch === '}') break;
      if (/\s/.test(ch)) {
        this.pos += 1;
        continue;
      }
      if (ch === '^' || ch === '_') {
        this.pos += 1;
        const script = this.readScriptArg(depth + 1);
        const base = nodes.pop() ?? { type: 'ident' as const, value: '' };
        if (ch === '^') {
          if (base.type === 'sub') {
            nodes.push({ type: 'subsup', base: base.base, sub: base.sub, sup: script });
          } else {
            nodes.push({ type: 'sup', base, exp: script });
          }
        } else if (base.type === 'sup') {
          nodes.push({ type: 'subsup', base: base.base, sub: script, sup: base.exp });
        } else {
          nodes.push({ type: 'sub', base, sub: script });
        }
        continue;
      }
      nodes.push(this.readAtom(depth));
    }
    return nodes;
  }

  private readGroup(depth: number): MathAstNode[] {
    this.skipSpaces();
    if (this.input[this.pos] === '{') {
      this.pos += 1;
      const body = this.parse(depth + 1);
      if (this.input[this.pos] === '}') this.pos += 1;
      return body;
    }
    if (this.pos >= this.input.length) return [];
    return [this.readAtom(depth + 1)];
  }

  private readRawBraceText(): string {
    this.skipSpaces();
    if (this.input[this.pos] !== '{') {
      const ch = this.input[this.pos] ?? '';
      this.pos += ch ? 1 : 0;
      return ch;
    }
    this.pos += 1;
    let out = '';
    let nesting = 1;
    while (this.pos < this.input.length && nesting > 0) {
      const ch = this.input[this.pos]!;
      this.pos += 1;
      if (ch === '{') nesting += 1;
      else if (ch === '}') {
        nesting -= 1;
        if (nesting === 0) break;
      }
      out += ch;
    }
    return out;
  }

  private readScriptArg(depth: number): MathAstNode[] {
    return this.readGroup(depth);
  }

  private skipSpaces(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
  }

  private readAtom(depth: number): MathAstNode {
    const ch = this.input[this.pos]!;
    if (ch === '{') {
      return { type: 'group', children: this.readGroup(depth) };
    }
    if (ch === '\\') {
      return this.readCommand(depth);
    }
    if (/\d/.test(ch)) {
      let num = '';
      while (this.pos < this.input.length && /[\d.]/.test(this.input[this.pos]!)) {
        num += this.input[this.pos]!;
        this.pos += 1;
      }
      return { type: 'number', value: num };
    }
    if (/[A-Za-z]/.test(ch)) {
      this.pos += 1;
      return { type: 'ident', value: ch };
    }
    this.pos += 1;
    return { type: 'op', value: ch };
  }

  private readCommand(depth: number): MathAstNode {
    this.pos += 1;
    if (this.pos >= this.input.length) return { type: 'op', value: '\\' };
    if (!/[A-Za-z]/.test(this.input[this.pos]!)) {
      const escaped = this.input[this.pos]!;
      this.pos += 1;
      if (escaped === ',' || escaped === ';' || escaped === '!' || escaped === ' ') {
        return { type: 'text', value: ' ' };
      }
      return { type: 'op', value: escaped };
    }
    let name = '';
    while (this.pos < this.input.length && /[A-Za-z]/.test(this.input[this.pos]!)) {
      name += this.input[this.pos]!;
      this.pos += 1;
    }
    if (BLOCKED_COMMANDS.has(name)) {
      // Render rejected commands as inert plain text (never attributes/links).
      return { type: 'text', value: `\\${name}` };
    }
    if (name === 'left' || name === 'right') {
      this.skipSpaces();
      const delim = this.input[this.pos] ?? '';
      if (delim === '.') {
        this.pos += 1;
        return { type: 'text', value: '' };
      }
      if (delim) {
        this.pos += 1;
        return { type: 'op', value: delim };
      }
      return { type: 'text', value: '' };
    }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const num = this.readGroup(depth + 1);
      const den = this.readGroup(depth + 1);
      return { type: 'frac', num, den };
    }
    if (name === 'sqrt') {
      return { type: 'sqrt', body: this.readGroup(depth + 1) };
    }
    if (name === 'text' || name === 'mathrm' || name === 'mathbf' || name === 'mathit' || name === 'operatorname') {
      return { type: 'text', value: this.readRawBraceText() };
    }
    const sym = SYMBOL_MAP[name];
    if (sym) return { type: sym.kind, value: sym.value };
    return { type: 'text', value: `\\${name}` };
  }
}

export function containsUnsafeMarkup(tex: string): boolean {
  return CURRENCY_OR_HTML_RE.test(tex);
}

export function parseSafeMathAst(tex: string): MathAstNode[] {
  const safe = String(tex ?? '').slice(0, MAX_MATH_CHARS).trim();
  if (!safe || containsUnsafeMarkup(safe)) {
    return [{ type: 'text', value: safe }];
  }
  return new SafeTexParser(safe).parse(0);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function astNodesToMathML(nodes: readonly MathAstNode[]): string {
  return nodes.map(astNodeToMathML).join('');
}

function astNodeToMathML(node: MathAstNode): string {
  switch (node.type) {
    case 'ident':
      return `<mi>${escapeXml(node.value)}</mi>`;
    case 'number':
      return `<mn>${escapeXml(node.value)}</mn>`;
    case 'op':
      return `<mo>${escapeXml(node.value)}</mo>`;
    case 'text':
      return node.value ? `<mtext>${escapeXml(node.value)}</mtext>` : '';
    case 'frac':
      return `<mfrac><mrow>${astNodesToMathML(node.num)}</mrow><mrow>${astNodesToMathML(node.den)}</mrow></mfrac>`;
    case 'sqrt':
      return `<msqrt><mrow>${astNodesToMathML(node.body)}</mrow></msqrt>`;
    case 'sup':
      return `<msup>${astNodeToMathML(node.base)}<mrow>${astNodesToMathML(node.exp)}</mrow></msup>`;
    case 'sub':
      return `<msub>${astNodeToMathML(node.base)}<mrow>${astNodesToMathML(node.sub)}</mrow></msub>`;
    case 'subsup':
      return `<msubsup>${astNodeToMathML(node.base)}<mrow>${astNodesToMathML(node.sub)}</mrow><mrow>${astNodesToMathML(node.sup)}</mrow></msubsup>`;
    case 'group':
      return `<mrow>${astNodesToMathML(node.children)}</mrow>`;
  }
}

/**
 * Serializes a TeX expression into strictly XML-escaped MathML.
 * Safe against HTML/script/event-handler/href injection.
 */
export function renderSafeMathToMathML(tex: string, display = false): string {
  const safe = String(tex ?? '').slice(0, MAX_MATH_CHARS).trim();
  const modeAttr = display ? ' display="block"' : '';
  if (!safe || containsUnsafeMarkup(safe)) {
    return `<math${modeAttr}><mtext>${escapeXml(safe)}</mtext></math>`;
  }
  const ast = parseSafeMathAst(safe);
  return `<math${modeAttr}><mrow>${astNodesToMathML(ast)}</mrow></math>`;
}
