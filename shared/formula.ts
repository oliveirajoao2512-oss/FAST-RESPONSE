/**
 * Tiny evaluator for the Excel formulas of the Fichas Técnicas de Processo (tolerances like
 * =IF(AM20="-","-",IF(OR(AM20<0,AM20<5),0,…)) and the check-list references ='FT1 - Sopradora'!$O$20).
 * Supports numbers, strings, booleans, cell references (optionally 'Sheet'!$A$1), the operators + - * / ^ & = <> < > <= >=
 * and the functions IF, AND, OR, NOT, ISNUMBER, ISBLANK, ROUND, ROUNDUP, ROUNDDOWN, ABS, MIN, MAX, SUM, A1:B2 ranges in
 * MIN/MAX/SUM. Anything else evaluates to the error "#NAME?", which the caller shows as a plain value.
 * Shared by server (cached values in the generated .xlsx) and web (live tolerance next to each field).
 */

export type FValue = number | string | boolean | null;
export type FError = { error: string };
export type FResult = FValue | FError;

export const isError = (v: unknown): v is FError => typeof v === 'object' && v !== null && 'error' in v;

type Tok =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'ref'; sheet: string | null; ref: string; ref2?: string }
  | { t: 'name'; v: string }
  | { t: 'op'; v: string }
  | { t: '('; } | { t: ')' } | { t: ',' }
  | { t: 'err'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const s = src.startsWith('=') ? src.slice(1) : src;
  while (i < s.length) {
    const c = s[i];
    if (c === ' ' || c === '\n' || c === '\r' || c === '\t') { i++; continue; }
    if (c === '"') {
      let j = i + 1; let v = '';
      while (j < s.length) {
        if (s[j] === '"') { if (s[j + 1] === '"') { v += '"'; j += 2; continue; } break; }
        v += s[j++];
      }
      out.push({ t: 'str', v }); i = j + 1; continue;
    }
    if (c === '#') {
      const m = /^#[A-Z0-9\/!?]+/i.exec(s.slice(i));
      out.push({ t: 'err', v: m ? m[0] : '#ERR' }); i += m ? m[0].length : 1; continue;
    }
    if (c === '(' || c === ')' || c === ',' || c === ';') { out.push(c === ';' ? { t: ',' } : { t: c } as Tok); i++; continue; }
    const two = s.slice(i, i + 2);
    if (two === '<=' || two === '>=' || two === '<>') { out.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/^&=<>%'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    // 'Sheet name'!A1 or Sheet!A1
    let sheet: string | null = null;
    let rest = s.slice(i);
    const quoted = /^'((?:[^']|'')+)'!/.exec(rest);
    const plain = /^([A-Za-z_][\w.]*)!/.exec(rest);
    if (quoted) { sheet = quoted[1].replace(/''/g, "'"); i += quoted[0].length; rest = s.slice(i); }
    else if (plain) { sheet = plain[1]; i += plain[0].length; rest = s.slice(i); }
    const ref = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?(?![\w(])/.exec(rest);
    if (ref) {
      out.push({ t: 'ref', sheet, ref: ref[1] + ref[2], ref2: ref[3] ? ref[3] + ref[4] : undefined });
      i += ref[0].length; continue;
    }
    if (sheet) { out.push({ t: 'err', v: '#REF!' }); continue; }
    const num = /^(\d+\.?\d*|\.\d+)(E[+-]?\d+)?/i.exec(rest);
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const name = /^[A-Za-z_][\w.]*/.exec(rest);
    if (name) { out.push({ t: 'name', v: name[0].toUpperCase() }); i += name[0].length; continue; }
    throw new Error(`caractere inesperado "${c}"`);
  }
  return out;
}

type Node =
  | { k: 'lit'; v: FResult }
  | { k: 'ref'; sheet: string | null; ref: string; ref2?: string }
  | { k: 'call'; name: string; args: Node[] }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'neg'; a: Node }
  | { k: 'pct'; a: Node };

const PREC: Record<string, number> = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

function parse(toks: Tok[]): Node {
  let p = 0;
  const peek = () => toks[p];
  function primary(): Node {
    const t = toks[p++];
    if (!t) throw new Error('fórmula incompleta');
    if (t.t === 'num') return { k: 'lit', v: t.v };
    if (t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'err') return { k: 'lit', v: { error: t.v } };
    if (t.t === 'ref') return { k: 'ref', sheet: t.sheet, ref: t.ref, ref2: t.ref2 };
    if (t.t === 'op' && t.v === '-') return { k: 'neg', a: unary() };
    if (t.t === 'op' && t.v === '+') return unary();
    if (t.t === '(') { const e = expr(0); if (toks[p++]?.t !== ')') throw new Error('parêntese'); return e; }
    if (t.t === 'name') {
      if (t.v === 'TRUE' || t.v === 'FALSE') { if (peek()?.t === '(') { p += 2; } return { k: 'lit', v: t.v === 'TRUE' }; }
      if (peek()?.t !== '(') return { k: 'lit', v: { error: '#NAME?' } };
      p++;
      const args: Node[] = [];
      if (peek()?.t === ')') { p++; return { k: 'call', name: t.v, args }; }
      for (;;) {
        // empty argument: IF(A1,,1)
        if (peek()?.t === ',' || peek()?.t === ')') args.push({ k: 'lit', v: null });
        else args.push(expr(0));
        const n = toks[p++];
        if (n?.t === ')') break;
        if (n?.t !== ',') throw new Error('argumentos');
      }
      return { k: 'call', name: t.v.replace(/^_XLFN\./, ''), args };
    }
    throw new Error('expressão inválida');
  }
  function unary(): Node {
    let n = primary();
    while (peek()?.t === 'op' && (peek() as any).v === '%') { p++; n = { k: 'pct', a: n }; }
    return n;
  }
  function expr(min: number): Node {
    let a = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || PREC[t.v] === undefined || PREC[t.v] < min) return a;
      p++;
      const prec = PREC[t.v];
      const b = expr(t.v === '^' ? prec : prec + 1);
      a = { k: 'bin', op: t.v, a, b };
    }
  }
  const n = expr(0);
  if (p !== toks.length) throw new Error('sobrou texto');
  return n;
}

const cache = new Map<string, Node | null>();
function compile(f: string): Node | null {
  let n = cache.get(f);
  if (n === undefined) {
    try { n = parse(tokenize(f)); } catch { n = null; }
    if (cache.size > 20000) cache.clear();
    cache.set(f, n);
  }
  return n;
}

/** Cell references (same-sheet refs have sheet = null) a formula reads; used to find the input cells of a template. */
export function formulaRefs(f: string): { sheet: string | null; ref: string }[] {
  const n = compile(f);
  const out: { sheet: string | null; ref: string }[] = [];
  const walk = (x: Node) => {
    if (x.k === 'ref') {
      if (!x.ref2) out.push({ sheet: x.sheet, ref: x.ref });
      else for (const r of expandRange(x.ref, x.ref2)) out.push({ sheet: x.sheet, ref: r });
    } else if (x.k === 'call') x.args.forEach(walk);
    else if (x.k === 'bin') { walk(x.a); walk(x.b); } else if (x.k === 'neg' || x.k === 'pct') walk(x.a);
  };
  if (n) walk(n);
  return out;
}

function splitRef(ref: string): [number, number] {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64);
  return [c - 1, Number(m[2])];
}
function colLetters(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
function expandRange(a: string, b: string): string[] {
  const [c1, r1] = splitRef(a); const [c2, r2] = splitRef(b);
  const out: string[] = [];
  if ((Math.abs(c2 - c1) + 1) * (Math.abs(r2 - r1) + 1) > 5000) return out;
  for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) out.push(colLetters(c) + r);
  return out;
}

/** reads a cell: its typed value, or the value of its formula */
export type CellReader = (sheet: string | null, ref: string) => FResult;

const num = (v: FResult): number | FError => {
  if (isError(v)) return v;
  if (v === null || v === '') return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number') return v;
  const n = Number(v.replace(',', '.'));
  return v.trim() !== '' && Number.isFinite(n) ? n : { error: '#VALUE!' };
};
const bool = (v: FResult): boolean | FError => {
  if (isError(v)) return v;
  if (typeof v === 'string') { const u = v.toUpperCase(); if (u === 'TRUE') return true; if (u === 'FALSE') return false; return { error: '#VALUE!' }; }
  return Boolean(v);
};
const text = (v: FValue): string => (v === null ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));
/** Excel ordering: numbers < text < booleans; empty compares as 0 or "" */
function compare(a: FValue, b: FValue): number {
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const rank = (x: FValue) => (typeof x === 'number' ? 0 : typeof x === 'string' ? 1 : 2);
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === 'string') { const x = a.toLowerCase(); const y = (b as string).toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return Number(a) - Number(b);
}
const roundTo = (x: number, d: number, mode: 'n' | 'u' | 'd') => {
  const f = 10 ** d;
  const y = Math.abs(x) * f;
  const r = mode === 'n' ? Math.round(Number(y.toPrecision(15))) : mode === 'u' ? Math.ceil(Number(y.toPrecision(15))) : Math.floor(Number(y.toPrecision(15)));
  return (Math.sign(x) * r) / f;
};

function evalNode(n: Node, get: CellReader, sheet: string | null): FResult {
  switch (n.k) {
    case 'lit': return n.v;
    case 'ref': return get(n.sheet ?? sheet, n.ref);
    case 'neg': { const a = num(evalNode(n.a, get, sheet)); return isError(a) ? a : -a; }
    case 'pct': { const a = num(evalNode(n.a, get, sheet)); return isError(a) ? a : a / 100; }
    case 'bin': {
      const a = evalNode(n.a, get, sheet); const b = evalNode(n.b, get, sheet);
      if (isError(a)) return a;
      if (isError(b)) return b;
      if (n.op === '&') return text(a) + text(b);
      if (['=', '<>', '<', '>', '<=', '>='].includes(n.op)) {
        const c = compare(a, b);
        return n.op === '=' ? c === 0 : n.op === '<>' ? c !== 0 : n.op === '<' ? c < 0 : n.op === '>' ? c > 0 : n.op === '<=' ? c <= 0 : c >= 0;
      }
      const x = num(a); const y = num(b);
      if (isError(x)) return x;
      if (isError(y)) return y;
      if (n.op === '+') return x + y;
      if (n.op === '-') return x - y;
      if (n.op === '*') return x * y;
      if (n.op === '/') return y === 0 ? { error: '#DIV/0!' } : x / y;
      return x ** y;
    }
    case 'call': {
      const args = n.args;
      const ev = (i: number) => (args[i] ? evalNode(args[i], get, sheet) : null);
      const flat = (): FResult[] => args.flatMap((a) => a.k === 'ref' && a.ref2
        ? expandRange(a.ref, a.ref2).map((r) => get(a.sheet ?? sheet, r)).filter((v) => typeof v === 'number' || isError(v))
        : [evalNode(a, get, sheet)]);
      switch (n.name) {
        case 'IF': {
          const c = bool(ev(0));
          if (isError(c)) return c;
          return c ? ev(1) : args.length > 2 ? ev(2) : false;
        }
        case 'AND': case 'OR': {
          let acc = n.name === 'AND';
          for (const v of flat()) {
            const b = bool(v);
            if (isError(b)) return b;
            acc = n.name === 'AND' ? acc && b : acc || b;
          }
          return acc;
        }
        case 'NOT': { const b = bool(ev(0)); return isError(b) ? b : !b; }
        case 'ISNUMBER': return typeof ev(0) === 'number';
        case 'ISBLANK': return ev(0) === null;
        case 'ISERROR': return isError(ev(0));
        case 'IFERROR': { const v = ev(0); return isError(v) ? ev(1) : v; }
        case 'ABS': { const x = num(ev(0)); return isError(x) ? x : Math.abs(x); }
        case 'ROUND': case 'ROUNDUP': case 'ROUNDDOWN': {
          const x = num(ev(0)); const d = num(ev(1));
          if (isError(x)) return x;
          if (isError(d)) return d;
          return roundTo(x, Math.trunc(d), n.name === 'ROUND' ? 'n' : n.name === 'ROUNDUP' ? 'u' : 'd');
        }
        case 'MIN': case 'MAX': case 'SUM': {
          const vals: number[] = [];
          for (const v of flat()) {
            if (isError(v)) return v;
            if (typeof v === 'number') vals.push(v);
            else if (typeof v === 'boolean') vals.push(v ? 1 : 0);
            else if (typeof v === 'string' && v !== '') { const x = num(v); if (isError(x)) return x; vals.push(x); }
          }
          if (n.name === 'SUM') return vals.reduce((s, x) => s + x, 0);
          return vals.length ? (n.name === 'MIN' ? Math.min(...vals) : Math.max(...vals)) : 0;
        }
        default: return { error: '#NAME?' };
      }
    }
  }
}

/** Evaluates a formula ("=..."); `sheet` is the sheet the formula lives in (for unqualified refs). */
export function evaluateFormula(formula: string, get: CellReader, sheet: string | null = null): FResult {
  const n = compile(formula);
  if (!n) return { error: '#NAME?' };
  try {
    return evalNode(n, get, sheet);
  } catch {
    return { error: '#VALUE!' };
  }
}

/**
 * Evaluates every formula of a set of sheets, following references between formulas (with a cycle guard).
 * `values` holds the typed inputs; `formulas` the formula of each formula cell; keys are "Sheet!A1".
 */
export function evaluateAll(values: Map<string, FValue>, formulas: Map<string, string>): Map<string, FResult> {
  const out = new Map<string, FResult>();
  const busy = new Set<string>();
  const get = (sheet: string | null, ref: string): FResult => {
    const key = `${sheet ?? ''}!${ref}`;
    if (out.has(key)) return out.get(key)!;
    const f = formulas.get(key);
    if (f === undefined) return values.get(key) ?? null;
    if (busy.has(key)) return { error: '#CIRC!' };
    busy.add(key);
    const v = evaluateFormula(f, get, sheet);
    busy.delete(key);
    out.set(key, v);
    return v;
  };
  for (const key of formulas.keys()) {
    const i = key.indexOf('!');
    get(key.slice(0, i), key.slice(i + 1));
  }
  return out;
}
