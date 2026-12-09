import { evaluateAll, formulaRefs, isError, type FResult, type FValue } from '../../../shared/formula.js';
import type { FichaBorder, FichaCell, FichaCqiItem, FichaField, FichaImage, FichaLayout, FichaStyle, FichaValues } from '../../../shared/fichas.js';
import { typedValue } from '../../../shared/fichas.js';
import { colIndex, colName, escapeXml, readZip, unescapeXml, XlsxError, zip } from './xlsx.js';

/**
 * Ficha Técnica de Processo models. The company's .xlsx model is kept byte for byte; the ficha sheet (the first sheet,
 * "FT…") is read to mirror it on screen (cells, merges, fonts, fills, borders, pictures) and to find the cells the
 * technician fills. The output is the same file with only those cell values changed, so logos, shapes, the check lists
 * (which read the ficha by formula), print setup and every other sheet stay exactly as in the model.
 */

type Attrs = Record<string, string>;
function attrs(tag: string): Attrs {
  const out: Attrs = {};
  for (const m of tag.matchAll(/([\w:]+)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}
const richText = (xml: string) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join('');
const splitRef = (ref: string): [number, number] => [colIndex(ref), Number(/\d+/.exec(ref)![0])];

interface RawCell { ref: string; c: number; r: number; s: number; t?: string; v?: string; f?: string; text?: string; value: FValue }

export interface ParsedModel {
  files: Map<string, () => Buffer>;
  sheetName: string;
  sheetPath: string;
  sheetNames: string[];
  sheetPaths: Map<string, string>;
  layout: FichaLayout;
  /** media of the pictures in the layout, by key */
  media: Map<string, { path: string; mime: string }>;
  productPicture: { drawingPath: string; anchorIndex: number } | null;
  /** where the ficha's product picture goes (px of the layout, plus the cell it starts at) */
  picture: { col: number; row: number; x: number; y: number; w: number; h: number; drawingPath: string } | null;
}

// ------------------------------------------------------------------ colors

const INDEXED = ['000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF', '000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF',
  'FFFF00', 'FF00FF', '00FFFF', '800000', '008000', '000080', '808000', '800080', '008080', 'C0C0C0', '808080', '9999FF', '993366', 'FFFFCC',
  'CCFFFF', '660066', 'FF8080', '0066CC', 'CCCCFF', '000080', 'FF00FF', 'FFFF00', '00FFFF', '800080', '800000', '008080', '0000FF', '00CCFF',
  'CCFFFF', 'CCFFCC', 'FFFF99', '99CCFF', 'FF99CC', 'CC99FF', 'FFCC99', '3366FF', '33CCCC', '99CC00', 'FFCC00', 'FF9900', 'FF6600', '666699',
  '969696', '003366', '339966', '003300', '333300', '993300', '993366', '333399', '333333'];

function tint(hex: string, t: number): string {
  if (!t) return hex;
  const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(...rgb); const min = Math.min(...rgb);
  let h = 0; let s = 0; let l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === rgb[0] ? (rgb[1] - rgb[2]) / d + (rgb[1] < rgb[2] ? 6 : 0) : max === rgb[1] ? (rgb[2] - rgb[0]) / d + 2 : (rgb[0] - rgb[1]) / d + 4;
    h /= 6;
  }
  l = t < 0 ? l * (1 + t) : l * (1 - t) + t;
  const hue = (p: number, q: number, x: number) => {
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  let out = [l, l, l];
  if (s) {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    out = [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)];
  }
  return out.map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

function themeColors(xml: string | undefined): string[] {
  if (!xml) return ['FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47'];
  const pick = (name: string) => {
    const m = new RegExp(`<a:${name}>([\\s\\S]*?)</a:${name}>`).exec(xml);
    const c = m && (/lastClr="([0-9A-Fa-f]{6})"/.exec(m[1]) ?? /val="([0-9A-Fa-f]{6})"/.exec(m[1]));
    return c ? c[1].toUpperCase() : '000000';
  };
  // index 0 = lt1, 1 = dk1, 2 = lt2, 3 = dk2 (Excel swaps the first pairs)
  return ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'].map(pick);
}

function color(tag: string | undefined, theme: string[]): string | undefined {
  if (!tag) return undefined;
  const a = attrs(tag);
  let hex: string | undefined;
  if (a.rgb) hex = a.rgb.slice(-6).toUpperCase();
  else if (a.theme !== undefined) hex = theme[Number(a.theme)];
  else if (a.indexed !== undefined) {
    const i = Number(a.indexed);
    if (i === 64 || i === 65) return undefined; // system foreground/background
    hex = INDEXED[i];
  }
  if (!hex) return undefined;
  return `#${tint(hex, Number(a.tint ?? 0))}`;
}

// ------------------------------------------------------------------ styles

interface XfStyle extends FichaStyle { border: { l?: [string, string]; r?: [string, string]; t?: [string, string]; b?: [string, string] } }

const BUILTIN_FMT: Record<number, string> = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%', 14: 'dd/mm/yyyy', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 22: 'dd/mm/yyyy hh:mm' };

function parseStyles(xml: string, theme: string[]): XfStyle[] {
  const numFmts = new Map<number, string>();
  for (const m of xml.matchAll(/<numFmt\b[^>]*>/g)) { const a = attrs(m[0]); numFmts.set(Number(a.numFmtId), a.formatCode); }
  const section = (name: string) => /<(\w+)\b[^>]*>/.test(xml) ? (new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(xml)?.[1] ?? '') : '';
  const fonts = [...section('fonts').matchAll(/<font\b[^>]*?(?:\/>|>([\s\S]*?)<\/font>)/g)].map((m) => {
    const x = m[1] ?? '';
    return {
      b: /<b\/>|<b val="(1|true)"\/>/.test(x), i: /<i\/>|<i val="(1|true)"\/>/.test(x), u: /<u\b(?![^>]*val="none")/.test(x),
      size: Number(/<sz val="([\d.]+)"/.exec(x)?.[1] ?? 11), name: /<name val="([^"]*)"/.exec(x)?.[1] ?? 'Calibri',
      color: color(/<color\b[^>]*\/>/.exec(x)?.[0], theme),
    };
  });
  const fills = [...section('fills').matchAll(/<fill>([\s\S]*?)<\/fill>|<fill\/>/g)].map((m) => {
    const x = m[1] ?? '';
    const type = /patternType="(\w+)"/.exec(x)?.[1];
    if (!type || type === 'none') return undefined;
    const fg = color(/<fgColor\b[^>]*\/>/.exec(x)?.[0], theme);
    if (type === 'solid') return fg;
    if (type === 'gray125') return undefined;
    // pattern fills (lightGray, darkGray…): a light shade of the pattern color over white
    const base = fg ?? '#000000';
    const k = type === 'lightGray' ? 0.25 : type === 'mediumGray' ? 0.5 : type === 'darkGray' ? 0.75 : 0.3;
    const mix = [1, 3, 5].map((i) => Math.round(255 - (255 - parseInt(base.slice(i, i + 2), 16)) * k).toString(16).padStart(2, '0')).join('');
    return `#${mix.toUpperCase()}`;
  });
  const borders = [...section('borders').matchAll(/<border\b[^>]*?(?:\/>|>([\s\S]*?)<\/border>)/g)].map((m) => {
    const x = m[1] ?? '';
    const side = (n: string): [string, string] | undefined => {
      const s = new RegExp(`<${n}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${n}>)`).exec(x);
      if (!s) return undefined;
      const st = /style="(\w+)"/.exec(s[1])?.[1];
      if (!st) return undefined;
      return [st, color(/<color\b[^>]*\/>/.exec(s[2] ?? '')?.[0], theme) ?? '#000000'];
    };
    return { l: side('left'), r: side('right'), t: side('top'), b: side('bottom') };
  });
  const xfs = [...section('cellXfs').matchAll(/<xf\b([^>]*?)(?:\/>|>([\s\S]*?)<\/xf>)/g)];
  return xfs.map((m) => {
    const a = attrs(m[1]);
    const al = attrs(/<alignment\b[^>]*>/.exec(m[2] ?? '')?.[0] ?? '');
    const f = fonts[Number(a.fontId ?? 0)] ?? fonts[0];
    const st: XfStyle = { border: borders[Number(a.borderId ?? 0)] ?? {} };
    const bg = fills[Number(a.fillId ?? 0)];
    if (bg) st.bg = bg;
    if (f) {
      st.font = f.name; st.size = f.size;
      if (f.color && f.color !== '#000000') st.color = f.color;
      if (f.b) st.b = 1;
      if (f.i) st.i = 1;
      if (f.u) st.u = 1;
    }
    if (al.horizontal && al.horizontal !== 'general') st.h = (al.horizontal === 'centerContinuous' || al.horizontal === 'distributed' ? 'center' : al.horizontal === 'fill' ? 'left' : al.horizontal) as FichaStyle['h'];
    st.v = (al.vertical === 'center' || al.vertical === 'top' ? al.vertical : al.vertical === 'justify' || al.vertical === 'distributed' ? 'center' : 'bottom') as FichaStyle['v'];
    if (al.wrapText === '1' || al.wrapText === 'true') st.wrap = 1;
    if (al.textRotation) {
      const r = Number(al.textRotation);
      st.rot = r === 255 ? 255 : r > 90 ? -(r - 90) : r;
    }
    const fmtId = Number(a.numFmtId ?? 0);
    const fmt = numFmts.get(fmtId) ?? BUILTIN_FMT[fmtId];
    if (fmt) st.fmt = fmt;
    return st;
  });
}

// ------------------------------------------------------------------ display of a value

export function formatValue(v: FValue | FResult, fmt?: string): string {
  if (v === null || v === undefined) return '';
  if (isError(v)) return v.error;
  if (typeof v === 'boolean') return v ? 'VERDADEIRO' : 'FALSO';
  if (typeof v === 'string') return v;
  const f = (fmt ?? '').replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
  if (/[dmy]/i.test(f) && !/0/.test(f) && v > 0 && v < 2958466) {
    const d = new Date(Math.round((v - 25569) * 86400000));
    const dd = String(d.getUTCDate()).padStart(2, '0'); const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    return /y/i.test(f) ? `${dd}/${mm}/${d.getUTCFullYear()}` : `${dd}/${mm}`;
  }
  const pct = f.includes('%');
  const x = pct ? v * 100 : v;
  const dec = /0\.(0+)/.exec(f)?.[1].length;
  const s = dec !== undefined ? x.toFixed(dec) : String(Number(x.toPrecision(10)));
  return s.replace('.', ',') + (pct ? '%' : '');
}

// ------------------------------------------------------------------ parse

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();

function sheetCells(xml: string, shared: string[]): RawCell[] {
  const cells: RawCell[] = [];
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const a = attrs(m[1]);
    const inner = m[2] ?? '';
    const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
    const fm = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/.exec(inner);
    const [c, r] = splitRef(a.r);
    const cell: RawCell = { ref: a.r, c, r, s: Number(a.s ?? 0), t: a.t, value: null };
    if (fm) {
      // shared formulas: the master has the text; children only have si — resolved below
      cell.f = fm[2] !== undefined ? unescapeXml(fm[2]) : undefined;
      const fa = attrs(fm[1]);
      if (fa.t === 'shared') (cell as any).si = fa.si;
      if (fa.t === 'shared' && fa.ref) (cell as any).sharedRef = fa.ref;
      if (cell.f === undefined && fa.t !== 'shared') cell.f = '';
    }
    if (a.t === 's' && v !== undefined) cell.value = shared[Number(v)] ?? '';
    else if (a.t === 'inlineStr') cell.value = richText(inner);
    else if (a.t === 'str') cell.value = v !== undefined ? unescapeXml(v) : '';
    else if (a.t === 'b') cell.value = v === '1';
    else if (a.t === 'e') cell.value = v ? unescapeXml(v) : null;
    else if (v !== undefined && v !== '') cell.value = Number(v);
    cells.push(cell);
  }
  // shared formulas: shift the master's relative references
  const masters = new Map<string, RawCell>();
  for (const c of cells) if ((c as any).si !== undefined && c.f) masters.set((c as any).si, c);
  for (const c of cells) {
    const si = (c as any).si;
    if (si !== undefined && c.f === undefined) {
      const m = masters.get(si);
      if (m?.f) c.f = shiftFormula(m.f, c.c - m.c, c.r - m.r);
    }
  }
  return cells;
}

function shiftFormula(f: string, dc: number, dr: number): string {
  return f.replace(/("[^"]*")|('(?:[^']|'')+'!|[A-Za-z_][\w.]*!)?(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w(])/g, (all, str, sheet, cAbs, col, rAbs, row) => {
    if (str) return str;
    const c = cAbs ? col : colName(colIndex(col) + dc);
    const r = rAbs ? row : String(Number(row) + dr);
    return `${sheet ?? ''}${cAbs}${c}${rAbs}${r}`;
  });
}

function relTargets(xml: string | undefined, base: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of (xml ?? '').matchAll(/<Relationship\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.TargetMode === 'External') continue;
    out.set(a.Id, resolvePath(base, a.Target));
  }
  return out;
}
function resolvePath(base: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = base.split('/').slice(0, -1);
  for (const p of target.split('/')) {
    if (p === '..') parts.pop();
    else if (p !== '.') parts.push(p);
  }
  return parts.join('/');
}
const relsOf = (path: string) => { const i = path.lastIndexOf('/'); return `${path.slice(0, i)}/_rels/${path.slice(i + 1)}.rels`; };

const EMU_PX = 9525;

export interface FieldOverrides { add?: Record<string, 'number' | 'text' | 'mark'>; remove?: string[] }

export function parseModel(buf: Buffer, overrides: FieldOverrides = {}): ParsedModel {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new XlsxError('O modelo precisa ser um arquivo Excel (.xlsx).');
  const files = readZip(buf);
  const text = (n: string) => files.get(n)?.().toString('utf8');
  const wb = text('xl/workbook.xml');
  if (!wb) throw new XlsxError('O arquivo não é uma planilha do Excel.');
  const wbRels = relTargets(text('xl/_rels/workbook.xml.rels'), 'xl/workbook.xml');
  const sheetPaths = new Map<string, string>();
  const sheetNames: string[] = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const a = attrs(m[0]);
    const p = wbRels.get(a['r:id']);
    if (p) { sheetPaths.set(a.name, p); sheetNames.push(a.name); }
  }
  const sheetName = sheetNames.find((n) => /^FT/i.test(n.trim())) ?? sheetNames[0];
  if (!sheetName) throw new XlsxError('O modelo não tem planilhas.');
  const sheetPath = sheetPaths.get(sheetName)!;
  const xml = text(sheetPath);
  if (!xml) throw new XlsxError('A planilha da ficha está vazia.');
  const shared = [...(text('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => richText(m[1]));
  const theme = themeColors(text('xl/theme/theme1.xml'));
  const xfs = parseStyles(text('xl/styles.xml') ?? '', theme);
  const cells = sheetCells(xml, shared);
  const byRef = new Map(cells.map((c) => [c.ref, c]));

  // ---- bounds: the print area of the ficha, else the used range
  const localId = sheetNames.indexOf(sheetName);
  let bounds: [number, number, number, number] | null = null;
  for (const m of wb.matchAll(/<definedName\b([^>]*)>([^<]*)<\/definedName>/g)) {
    const a = attrs(m[1]);
    if (a.name === '_xlnm.Print_Area' && Number(a.localSheetId) === localId) {
      const r = /\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)/.exec(unescapeXml(m[2]));
      if (r) bounds = [colIndex(r[1]), Number(r[2]), colIndex(r[3]), Number(r[4])];
    }
  }
  if (!bounds) {
    const used = cells.filter((c) => c.value !== null && c.value !== '' || c.f);
    bounds = [0, 1, Math.max(...used.map((c) => c.c)), Math.max(...used.map((c) => c.r))];
  }
  const [c0, r0, c1, r1] = bounds;

  // ---- column widths and row heights in px
  const fmtPr = attrs(/<sheetFormatPr\b[^>]*>/.exec(xml)?.[0] ?? '');
  const defColW = Number(fmtPr.defaultColWidth ?? (Number(fmtPr.baseColWidth ?? 8) + 0.71));
  const defRowH = Number(fmtPr.defaultRowHeight ?? 15);
  const colW = (w: number) => Math.max(0, Math.round(w * 7 + 5 * (w > 0 ? 1 : 0)));
  const colPx: number[] = [];
  for (let c = 0; c <= c1; c++) colPx[c] = colW(defColW);
  for (const m of xml.matchAll(/<col\b[^>]*>/g)) {
    const a = attrs(m[0]);
    for (let c = Number(a.min) - 1; c <= Math.min(Number(a.max) - 1, c1); c++) colPx[c] = a.hidden === '1' ? 0 : colW(Number(a.width ?? defColW));
  }
  const rowPx: number[] = [];
  for (let r = 1; r <= r1; r++) rowPx[r] = Math.round((defRowH * 4) / 3);
  for (const m of xml.matchAll(/<row\b[^>]*>/g)) {
    const a = attrs(m[0]);
    const r = Number(a.r);
    if (r > r1) continue;
    rowPx[r] = a.hidden === '1' ? 0 : a.ht ? Math.round((Number(a.ht) * 4) / 3) : rowPx[r];
  }
  const xAt: number[] = [0]; // x of column c relative to c0
  for (let c = c0; c <= c1 + 1; c++) xAt[c - c0 + 1] = xAt[c - c0] + (colPx[c] ?? 0);
  const yAt: number[] = [0];
  for (let r = r0; r <= r1 + 1; r++) yAt[r - r0 + 1] = yAt[r - r0] + (rowPx[r] ?? 0);
  const X = (c: number) => xAt[Math.max(0, Math.min(c, c1 + 1) - c0)];
  const Y = (r: number) => yAt[Math.max(0, Math.min(r, r1 + 1) - r0)];

  // ---- merges
  const merged = new Map<string, [number, number, number, number]>(); // top-left ref -> c0,r0,c1,r1
  const covered = new Set<string>();
  for (const m of xml.matchAll(/<mergeCell ref="([A-Z]+\d+):([A-Z]+\d+)"/g)) {
    const [a, ar] = splitRef(m[1]); const [b, br] = splitRef(m[2]);
    merged.set(m[1], [a, ar, b, br]);
    for (let r = ar; r <= br; r++) for (let c = a; c <= b; c++) if (r !== ar || c !== a) covered.add(colName(c) + r);
  }
  const box = (ref: string): [number, number, number, number] => {
    const m = merged.get(ref);
    if (m) return m;
    const [c, r] = splitRef(ref);
    return [c, r, c, r];
  };

  // ---- formulas and constants
  const formulas: Record<string, string> = {};
  const constants: Record<string, FValue> = {};
  for (const c of cells) {
    if (c.f !== undefined) formulas[c.ref] = c.f.startsWith('=') ? c.f : `=${c.f}`;
    else if (c.value !== null && c.value !== '') constants[c.ref] = c.value;
  }
  const referenced = new Set<string>();
  for (const f of Object.values(formulas)) for (const r of formulaRefs(f)) if (r.sheet === null || r.sheet === sheetName) referenced.add(r.ref);

  // ---- visible top-left cells inside the bounds, in reading order
  const inside = (c: number, r: number) => c >= c0 && c <= c1 && r >= r0 && r <= r1;
  const grid = cells.filter((c) => inside(c.c, c.r) && !covered.has(c.ref)).sort((a, b) => a.r - b.r || a.c - b.c);
  const textOf = (c: RawCell | undefined) => (c && typeof c.value === 'string' ? c.value : '');
  const isNum = (c: RawCell) => typeof c.value === 'number';
  const paramRow = grid.find((c) => /P ?A ?R ?A ?M ?E ?T ?R ?O ?S/.test(norm(textOf(c))) && norm(textOf(c)).includes(' '))?.r
    ?? grid.find((c) => /^PARAMETROS/.test(norm(textOf(c))))?.r ?? 12;
  const footerRow = grid.find((c) => /^PLANO DE REACAO/.test(norm(textOf(c))))?.r ?? r1 + 1;

  const fields: FichaField[] = [];
  const auto: FichaLayout['auto'] = {};
  const fieldAt = new Set<string>();
  const add = (cell: RawCell, kind: FichaField['kind'], label: string) => {
    if (fieldAt.has(cell.ref) || cell.f !== undefined) return;
    fieldAt.add(cell.ref);
    fields.push({ ref: cell.ref, kind, label: label.replace(/\s+/g, ' ').replace(/[:\s]+$/, '').trim() });
  };
  const rowCells = new Map<number, RawCell[]>();
  for (const c of grid) { const l = rowCells.get(c.r) ?? []; l.push(c); rowCells.set(c.r, l); }

  // header: label: value … ( x ) OPTION …
  const HEADER_LABEL = /^(PART NUMBER|NOME DA PECA|CLIENTE|CICLO|PESO|O TREFILA|TREFILA|TIPO|SOPRO POR|MATERIA-PRIMA|MATERIA PRIMA|% MAX MOIDO|DESUMIDIFICACAO|TEMPERATURA E TEMPO|ANEL|ANGULO|CAVIDADES)/;
  const TOKENS = new Set(['(', ')', 'MM.', 'MM', '°', 'M-', 'T-', 'D-', '-', 'X']);
  for (const [r, list] of rowCells) {
    if (r >= paramRow) continue;
    let label = '';
    let inParen = false;
    let afterParen = false;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const t = textOf(c).trim();
      const n = norm(t);
      if (/^M[AÁ]QUINA\s*-/i.test(t) || /^MAQUINA\s*-/.test(n)) { auto.machine = c.ref; auto.machinePrefix = t.replace(/-\s*.*$/, '- '); continue; }
      if (c.f !== undefined) continue;
      if (t === '(') { inParen = true; continue; }
      if (t === ')') { inParen = false; afterParen = true; continue; }
      if (inParen) {
        // the option is the text right after ")"
        const opt = list.slice(i + 1).find((x) => textOf(x).trim() !== ')' && textOf(x).trim() !== '');
        add(c, 'mark', `${label} ${opt ? textOf(opt) : ''}`);
        continue;
      }
      const nextText = list.slice(i + 1).find((x) => textOf(x).trim() !== '');
      const isLabel = /:\s*$/.test(t) || /^N[°º]/.test(t) || HEADER_LABEL.test(n) || textOf(nextText).trim() === '(';
      if (isLabel) { label = t; afterParen = false; continue; }
      if (afterParen && t !== '') { afterParen = false; continue; } // option text
      if (!label) continue;
      if (TOKENS.has(n) && !(n === 'X' || n === '-')) continue;
      const [a, , b] = box(c.ref);
      if (t === '' && !isNum(c) && b - a < 1) continue; // thin spacer cells
      add(c, isNum(c) ? 'number' : 'text', label);
    }
  }
  // empty header cells right after a label are often absent from the XML (no style): nothing to do, the layout keeps them blank

  // parameters: nominal values read by the tolerance formulas, other numbers and marks
  const itemCols: [number, number, number][] = []; // c0, c1, header row
  for (const c of grid) if (c.r > paramRow && c.r < footerRow && /^ITEM$/.test(norm(textOf(c)))) { const [a, , b] = box(c.ref); itemCols.push([a, b, c.r]); }
  const inItemCol = (c: RawCell) => itemCols.some(([a, b, hr]) => c.c >= a && c.c <= b && c.r > hr && c.r - hr < 80);
  const labelFor = (c: RawCell) => {
    const list = rowCells.get(c.r) ?? [];
    let item = '';
    let label = '';
    for (const x of list) {
      if (x.c >= c.c) break;
      const t = textOf(x).trim();
      if (isNum(x) && inItemCol(x)) { item = String(x.value); label = ''; continue; }
      if (t && !['(-)', '(+)', '-', '(', ')'].includes(t) && !/^x$/i.test(t) && x.f === undefined) label = t;
      else if (isNum(x) && /^PONTO/.test(norm(label))) label = `${label} ${x.value}`;
    }
    return item ? `${item} · ${label}` : label;
  };
  const shaded = (c: RawCell) => {
    // critical parameters are shaded in the model; look at the label cell of the row
    const list = rowCells.get(c.r) ?? [];
    const lab = [...list].reverse().find((x) => x.c < c.c && typeof x.value === 'string' && x.value.trim().length > 2 && x.f === undefined);
    const bg = lab ? xfs[lab.s]?.bg : undefined;
    return !!bg && bg !== '#FFFFFF';
  };
  // rows of parameters: they have a tolerance "(-)" / "(+)" or a nominal read by a formula; other numbers are titles
  const paramRows = new Set<number>();
  for (const c of grid) if (c.r > paramRow && c.r < footerRow && (/^\([-+]\)$/.test(textOf(c).trim()) || referenced.has(c.ref))) paramRows.add(c.r);
  for (const c of grid) {
    if (c.r <= paramRow || c.r >= footerRow || c.f !== undefined) continue;
    const t = textOf(c).trim();
    const left = (rowCells.get(c.r) ?? []).filter((x) => x.c < c.c).pop();
    const afterItem = left && /^ITEM$/.test(norm(textOf(left)));
    if (referenced.has(c.ref)) add(c, 'number', labelFor(c));
    else if (isNum(c) && !inItemCol(c) && !afterItem && paramRows.has(c.r) && !(X(box(c.ref)[2] + 1) - X(c.c) <= 24 && left && textOf(left).trim().length > 2)) add(c, 'number', labelFor(c));
    else if (/^x$/i.test(t)) add(c, 'mark', labelFor(c));
  }
  // referenced cells that do not exist in the XML yet (blank model) or sit in merged areas
  for (const ref of referenced) {
    if (fieldAt.has(ref) || covered.has(ref) || formulas[ref] !== undefined) continue;
    const [c, r] = splitRef(ref);
    if (!inside(c, r) || r <= paramRow || r >= footerRow) continue;
    const raw: RawCell = byRef.get(ref) ?? { ref, c, r, s: 0, value: null };
    if (raw.f === undefined) add(raw, 'number', labelFor(raw));
  }
  // the administrator's adjustments of the detected fields
  for (const ref of overrides.remove ?? []) {
    const i = fields.findIndex((f) => f.ref === ref);
    if (i >= 0) { fields.splice(i, 1); fieldAt.delete(ref); }
  }
  for (const [ref, kind] of Object.entries(overrides.add ?? {})) {
    if (!/^[A-Z]{1,3}\d{1,5}$/.test(ref) || covered.has(ref) || formulas[ref] !== undefined) continue;
    const [c, r] = splitRef(ref);
    if (!inside(c, r)) continue;
    const raw: RawCell = byRef.get(ref) ?? { ref, c, r, s: 0, value: null };
    add(raw, kind, r < paramRow ? (rowCells.get(r) ?? []).filter((x) => x.c < c && textOf(x).trim()).map((x) => textOf(x).trim()).pop() ?? ref : labelFor(raw) || ref);
  }
  // limits: formula cells next to "(-)" / "(+)" that read the nominal
  for (const c of grid) {
    if (c.f === undefined) continue;
    const left = (rowCells.get(c.r) ?? []).filter((x) => x.c < c.c).pop();
    const sign = left ? textOf(left).trim() : '';
    if (sign !== '(-)' && sign !== '(+)') continue;
    const refs = formulaRefs(formulas[c.ref]).filter((r) => r.sheet === null).map((r) => r.ref);
    const nominal = fields.find((f) => refs.includes(f.ref));
    if (nominal) nominal[sign === '(-)' ? 'min' : 'max'] = c.ref;
  }
  for (const f of fields) {
    const raw = byRef.get(f.ref);
    if (f.min && raw && shaded(raw)) f.critical = 1;
  }
  // footer: revision date and number
  for (const c of grid) {
    if (c.r < footerRow) continue;
    const n = norm(textOf(c));
    const next = (rowCells.get(c.r) ?? []).find((x) => x.c > c.c && x.f === undefined);
    if (!next) continue;
    if (n === 'DATA:' && !auto.date) auto.date = next.ref;
    if ((n === 'REVISAO:' || n === 'REV.:') && !auto.revision) auto.revision = next.ref;
  }
  if (auto.machine) delete constants[auto.machine];
  if (auto.date) delete constants[auto.date];
  if (auto.revision) delete constants[auto.revision];
  for (const f of fields) delete constants[f.ref];

  // ---- styles in use and layout cells (every styled or valued cell, merges as one box)
  const styleIndex = new Map<string, number>();
  const styles: FichaStyle[] = [];
  const styleOf = (s: number) => {
    const { border: _b, ...st } = xfs[s] ?? { border: {} };
    const key = JSON.stringify(st);
    let i = styleIndex.get(key);
    if (i === undefined) { i = styles.length; styles.push(st); styleIndex.set(key, i); }
    return i;
  };
  const outCells: FichaCell[] = [];
  const borderMap = new Map<string, FichaBorder>();
  const WIDTH: Record<string, number> = { thin: 1, hair: 1, dotted: 1, dashed: 1, dashDot: 1, dashDotDot: 1, medium: 2, mediumDashed: 2, mediumDashDot: 2, mediumDashDotDot: 2, slantDashDot: 2, thick: 3, double: 3 };
  const seg = (x1: number, y1: number, x2: number, y2: number, b: [string, string] | undefined) => {
    if (!b || x1 === x2 && y1 === y2) return;
    const key = `${x1},${y1},${x2},${y2}`;
    const w = WIDTH[b[0]] ?? 1;
    const prev = borderMap.get(key);
    if (prev && prev.w >= w) return;
    const out: FichaBorder = { x1, y1, x2, y2, w, color: b[1] };
    if (/dot/i.test(b[0]) || b[0] === 'hair') out.dash = 1;
    else if (/dash/i.test(b[0])) out.dash = 2;
    if (b[0] === 'double') out.double = 1;
    borderMap.set(key, out);
  };
  const computed = evaluateAll(
    new Map(Object.entries(constants).map(([k, v]) => [`!${k}`, v])),
    new Map(Object.entries(formulas).map(([k, f]) => [`!${k}`, f])),
  );
  const borderSides = (ref: string) => xfs[byRef.get(ref)?.s ?? 0]?.border ?? {};
  for (const c of grid) {
    const [a, ar, b, br] = box(c.ref);
    const x = X(a); const y = Y(ar); const w = X(Math.min(b, c1) + 1) - x; const h = Y(Math.min(br, r1) + 1) - y;
    if (w <= 0 || h <= 0) continue;
    const st = xfs[c.s] ?? { border: {} };
    // borders of a merged area come from its edge cells
    for (let cc = a; cc <= Math.min(b, c1); cc++) {
      seg(X(cc), y, X(cc + 1), y, borderSides(colName(cc) + ar).t ?? (cc === a ? st.border.t : undefined));
      seg(X(cc), y + h, X(cc + 1), y + h, borderSides(colName(cc) + br).b ?? (cc === a ? st.border.b : undefined));
    }
    for (let rr = ar; rr <= Math.min(br, r1); rr++) {
      seg(x, Y(rr), x, Y(rr + 1), borderSides(colName(a) + rr).l ?? (rr === ar ? st.border.l : undefined));
      seg(x + w, Y(rr), x + w, Y(rr + 1), borderSides(colName(b) + rr).r ?? (rr === ar ? st.border.r : undefined));
    }
    const isField = fieldAt.has(c.ref);
    const isAuto = c.ref === auto.machine || c.ref === auto.date || c.ref === auto.revision;
    let text: string | undefined;
    if (c.f !== undefined) text = formatValue(computed.get(`!${c.ref}`) ?? null, st.fmt);
    else if (!isField && !isAuto && c.value !== null) text = formatValue(c.value, st.fmt);
    if (!text && !st.bg && !isField && !isAuto && !st.border.l && !st.border.r && !st.border.t && !st.border.b) continue;
    const cell: FichaCell = { ref: c.ref, x, y, w, h, s: styleOf(c.s) };
    if (text) cell.text = text;
    if (c.f !== undefined) cell.formula = 1;
    outCells.push(cell);
  }
  // fields that do not exist in the XML (blank cells without style)
  for (const f of fields) {
    if (outCells.some((c) => c.ref === f.ref)) continue;
    const [a, ar, b, br] = box(f.ref);
    outCells.push({ ref: f.ref, x: X(a), y: Y(ar), w: X(b + 1) - X(a), h: Y(br + 1) - Y(ar), s: styleOf(0) });
  }

  // ---- pictures of the ficha sheet
  const images: FichaImage[] = [];
  const media = new Map<string, { path: string; mime: string }>();
  let productPicture: ParsedModel['productPicture'] = null;
  const sheetRels = relTargets(text(relsOf(sheetPath)), sheetPath);
  const drawingRel = /<drawing r:id="([^"]+)"/.exec(xml)?.[1];
  const drawingPath = drawingRel ? sheetRels.get(drawingRel) : undefined;
  const drawing = drawingPath ? text(drawingPath) : undefined;
  if (drawingPath && drawing) {
    const dRels = relTargets(text(relsOf(drawingPath)), drawingPath);
    const anchors = [...drawing.matchAll(/<xdr:(oneCellAnchor|twoCellAnchor|absoluteAnchor)\b[\s\S]*?<\/xdr:\1>/g)];
    anchors.forEach((m, idx) => {
      const body = m[0];
      if (!/<xdr:pic>/.test(body)) return;
      const embed = /r:embed="([^"]+)"/.exec(body)?.[1];
      const path = embed ? dRels.get(embed) : undefined;
      if (!path || !files.has(path)) return;
      const pos = (tag: string) => {
        const t = new RegExp(`<xdr:${tag}>([\\s\\S]*?)</xdr:${tag}>`).exec(body)?.[1];
        if (!t) return null;
        const g = (n: string) => Number(new RegExp(`<xdr:${n}>(-?\\d+)</xdr:${n}>`).exec(t)?.[1] ?? 0);
        return { c: g('col'), co: g('colOff'), r: g('row') + 1, ro: g('rowOff') };
      };
      const from = pos('from');
      if (!from) return;
      const x = X(from.c) + Math.round(from.co / EMU_PX);
      const y = Y(from.r) + Math.round(from.ro / EMU_PX);
      let w = 0; let h = 0;
      const to = pos('to');
      const ext = /<xdr:ext cx="(\d+)" cy="(\d+)"/.exec(body);
      if (m[1] === 'twoCellAnchor' && to) { w = X(to.c) + Math.round(to.co / EMU_PX) - x; h = Y(to.r) + Math.round(to.ro / EMU_PX) - y; }
      else if (ext) { w = Math.round(Number(ext[1]) / EMU_PX); h = Math.round(Number(ext[2]) / EMU_PX); }
      if (w <= 0 || h <= 0) return;
      const key = `img${idx}`;
      const ext2 = path.split('.').pop()!.toLowerCase();
      media.set(key, { path, mime: ext2 === 'png' ? 'image/png' : ext2 === 'gif' ? 'image/gif' : ext2 === 'emf' ? 'image/emf' : 'image/jpeg' });
      const img: FichaImage = { key, x, y, w, h };
      if (from.r > paramRow && !productPicture) { img.product = 1; productPicture = { drawingPath, anchorIndex: idx }; }
      images.push(img);
    });
  }
  // the product picture area: below the "Imagem do Produto" / "Desenho do produto" title, down to the next content
  let picture: ParsedModel['picture'] = null;
  const title = grid.find((c) => /^(IMAGEM|DESENHO) DO PRODUTO/.test(norm(textOf(c))));
  if (title && drawingPath) {
    const [a, , b, br] = box(title.ref);
    let end = br + 1;
    while (end <= Math.min(r1, footerRow - 1) && !grid.some((x) => x.r === end && x.c >= a && x.c <= b && (textOf(x).trim() !== '' || isNum(x) || x.f !== undefined))) end++;
    const x = X(a); const y = Y(br + 1); const w = X(b + 1) - x; const h = Y(end) - y;
    if (w > 20 && h > 20) picture = { col: a, row: br, x, y, w, h, drawingPath };
  }
  // ---- the CQI-23 check list: lines whose NOM reads a nominal of the ficha (models keep it in "Check List" sheets)
  const cqi: FichaCqiItem[] = [];
  const tolFields = new Map(fields.filter((f) => f.min || f.max).map((f) => [f.ref, f]));
  for (const name of sheetNames) {
    if (name === sheetName || !/CHECK/.test(norm(name)) || /PRE.?FECH/.test(norm(name))) continue;
    const cx = text(sheetPaths.get(name)!);
    // a check list with many broken references (#REF!, model 18) is not trusted: the critical fields stand in for it
    if (!cx) continue;
    const forms = [...cx.matchAll(/<f\b[^>]*>([^<]*)<\/f>/g)];
    if (forms.filter((m) => m[1].includes('#REF!')).length > forms.length * 0.1) continue;
    const rows = new Map<number, RawCell[]>();
    for (const c of sheetCells(cx, shared)) rows.set(c.r, [...(rows.get(c.r) ?? []), c]);
    for (const r of [...rows.keys()].sort((a, b) => a - b)) {
      const line = rows.get(r)!.sort((a, b) => a.c - b.c);
      const str = (c: RawCell) => (typeof c.value === 'string' ? c.value.replace(/\s+/g, ' ').trim() : '');
      const unitLike = (t: string) => /^\(?\s*(°C|ºC|SEG|S|%|MM|BAR|MM\/S|RPM|KGF?|G|CM³?)\s*\)?$/i.test(t);
      // a row may hold several check list blocks side by side: each NOM cell takes the label and unit to its left
      line.forEach((cell, i) => {
        if (!cell.f) return;
        let ref: string | null = null;
        for (const m of cell.f.matchAll(/(?:'((?:[^']|'')+)'|([A-Za-z0-9_.]+))!\$?([A-Z]{1,3})\$?(\d+)/g)) {
          const sh = (m[1] ?? m[2]).replace(/''/g, "'");
          if (sh === sheetName && tolFields.has(`${m[3]}${m[4]}`)) { ref = `${m[3]}${m[4]}`; break; }
        }
        if (!ref || cqi.some((x) => x.ref === ref)) return;
        let unit: string | undefined;
        let label = '';
        for (let j = i - 1; j >= 0; j--) {
          const t = str(line[j]);
          if (!t || /^#/.test(t) || /^[-\d.,]+$/.test(t)) continue;
          if (unitLike(t)) { unit ??= t.replace(/^\(\s*|\s*\)$/g, ''); continue; }
          label = t;
          break;
        }
        // the ficha's item number in front: model 17 has three "ZONA 1" (one per head)
        const own = tolFields.get(ref)!.label;
        const num = /^(\d+)\s*·/.exec(own)?.[1];
        const text = label || own.replace(/^\d+\s*·\s*/, '') || ref;
        cqi.push({ ref, label: num && !/^\d/.test(text) ? `${num} · ${text}` : text, ...(unit ? { unit } : {}) });
      });
    }
  }
  // the critical (shaded) parameters are controlled every shift too (footer of the models)
  for (const f of fields) if (f.critical && (f.min || f.max) && !cqi.some((x) => x.ref === f.ref)) cqi.push({ ref: f.ref, label: f.label || f.ref });
  const layout: FichaLayout = {
    sheet: sheetName,
    width: X(c1 + 1),
    height: Y(r1 + 1),
    cells: outCells,
    styles,
    borders: [...borderMap.values()],
    images,
    fields,
    formulas,
    constants,
    auto,
  };
  if (picture) layout.picture = { x: picture.x, y: picture.y, w: picture.w, h: picture.h };
  if (cqi.length) layout.cqi = cqi;
  return { files, sheetName, sheetPath, sheetNames, sheetPaths, layout, media, productPicture, picture };
}

// ------------------------------------------------------------------ generate

function cellXml(ref: string, s: string | undefined, v: FValue | FResult, formula?: string): string {
  const sAttr = s ? ` s="${s}"` : '';
  if (formula !== undefined) {
    const f = `<f>${escapeXml(formula.replace(/^=/, ''))}</f>`;
    if (v === null || v === undefined) return `<c r="${ref}"${sAttr}>${f}</c>`;
    if (isError(v)) return `<c r="${ref}"${sAttr} t="e">${f}<v>${escapeXml(v.error)}</v></c>`;
    if (typeof v === 'number') return `<c r="${ref}"${sAttr}>${f}<v>${v}</v></c>`;
    if (typeof v === 'boolean') return `<c r="${ref}"${sAttr} t="b">${f}<v>${v ? 1 : 0}</v></c>`;
    return `<c r="${ref}"${sAttr} t="str">${f}<v>${escapeXml(v)}</v></c>`;
  }
  if (v === null || v === undefined || v === '') return `<c r="${ref}"${sAttr}/>`;
  if (typeof v === 'number') return `<c r="${ref}"${sAttr}><v>${v}</v></c>`;
  if (typeof v === 'boolean') return `<c r="${ref}"${sAttr} t="b"><v>${v ? 1 : 0}</v></c>`;
  if (isError(v)) return `<c r="${ref}"${sAttr} t="e"><v>${escapeXml(v.error)}</v></c>`;
  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`;
}

/** sets cell values (and formula results) in a worksheet XML, keeping each cell's style and every other element */
function patchSheet(xml: string, values: Map<string, { v: FValue | FResult; formula?: string }>): string {
  if (!values.size) return xml;
  const pending = new Map(values);
  const sheetData = /<sheetData\s*\/>|<sheetData\b[^>]*>([\s\S]*?)<\/sheetData>/.exec(xml);
  if (!sheetData) return xml;
  let body = sheetData[1] ?? '';
  body = body.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (all, at: string) => {
    const a = attrs(at);
    const want = pending.get(a.r);
    if (!want) return all;
    pending.delete(a.r);
    return cellXml(a.r, a.s, want.v, want.formula);
  });
  if (pending.size) {
    // cells that are not in the XML yet: add them to their rows, in column order
    const byRow = new Map<number, [string, { v: FValue | FResult; formula?: string }][]>();
    for (const [ref, v] of pending) { const r = splitRef(ref)[1]; const l = byRow.get(r) ?? []; l.push([ref, v]); byRow.set(r, l); }
    for (const [r, list] of byRow) {
      const rowRe = new RegExp(`<row\\b[^>]*\\br="${r}"[^>]*?(?:/>|>([\\s\\S]*?)</row>)`);
      const m = rowRe.exec(body);
      const newCells = list.map(([ref, v]) => ({ c: colIndex(ref), xml: cellXml(ref, undefined, v.v, v.formula) }));
      if (m) {
        const open = /<row\b[^>]*?(?=\/?>)/.exec(m[0])![0].replace(/\s+spans="[^"]*"/, '');
        const existing = [...(m[1] ?? '').matchAll(/<c\b[^>]*?(?:\/>|>[\s\S]*?<\/c>)/g)].map((x) => ({ c: colIndex(attrs(/<c\b[^>]*>/.exec(x[0])![0]).r), xml: x[0] }));
        const all = [...existing, ...newCells].sort((x, y) => x.c - y.c);
        body = body.replace(m[0], `${open}>${all.map((x) => x.xml).join('')}</row>`);
      } else {
        const rows = [...body.matchAll(/<row\b[^>]*\br="(\d+)"/g)];
        const after = rows.find((x) => Number(x[1]) > r);
        const rowXml = `<row r="${r}">${newCells.sort((x, y) => x.c - y.c).map((x) => x.xml).join('')}</row>`;
        body = after ? body.slice(0, after.index) + rowXml + body.slice(after.index) : body + rowXml;
      }
    }
  }
  return xml.slice(0, sheetData.index) + `<sheetData>${body}</sheetData>` + xml.slice(sheetData.index + sheetData[0].length);
}

export interface GenerateInput {
  values: FichaValues;
  machine: string;
  /** dd/mm/yyyy date of the revision, as an Excel serial */
  dateSerial: number;
  revision: number;
  /** rows to append to the "Revisão" sheet (history of the ficha) */
  history: { revision: number; dateSerial: number; description: string; by: string }[];
  /** product picture of the ficha; without one the model's sample picture is removed */
  picture?: { data: Buffer; mime: string; width: number; height: number } | null;
}

/** the model file with the ficha values written in; every formula of the workbook gets its value recomputed */
export function generateFicha(model: ParsedModel, input: GenerateInput): Buffer {
  const text = (n: string) => model.files.get(n)?.().toString('utf8') ?? '';
  const L = model.layout;
  const out = new Map<string, Buffer>();
  for (const [name, get] of model.files) out.set(name, get());

  // ---- values of the ficha sheet
  const values = new Map<string, FValue>();
  for (const f of L.fields) values.set(f.ref, typedValue(f.kind, input.values[f.ref]));
  if (L.auto.machine) values.set(L.auto.machine, `${L.auto.machinePrefix ?? 'Máquina - '}${input.machine}`);
  if (L.auto.date) values.set(L.auto.date, input.dateSerial);
  if (L.auto.revision) values.set(L.auto.revision, input.revision);

  // ---- every sheet's cells, to recompute all formulas (check lists read the ficha)
  const sharedStrings = [...text('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => richText(m[1]));
  const allValues = new Map<string, FValue>();
  const allFormulas = new Map<string, string>();
  const sheetXml = new Map<string, string>();
  for (const name of model.sheetNames) {
    const path = model.sheetPaths.get(name)!;
    const xml = text(path);
    sheetXml.set(name, xml);
    for (const c of sheetCells(xml, sharedStrings)) {
      if (c.f !== undefined) allFormulas.set(`${name}!${c.ref}`, c.f.startsWith('=') ? c.f : `=${c.f}`);
      else allValues.set(`${name}!${c.ref}`, c.value);
    }
  }
  for (const [ref, v] of values) { allValues.set(`${model.sheetName}!${ref}`, v); allFormulas.delete(`${model.sheetName}!${ref}`); }

  // ---- history sheet ("Revisão": Revis. | Data | Descrição | Responsável)
  const histName = model.sheetNames.find((n) => /^revis/i.test(norm(n).toLowerCase()) && !/DOCUMENTO/.test(norm(n)));
  const histPatch = new Map<string, { v: FValue }>();
  if (histName) {
    // rows 2.. are rewritten with the ficha history; leftovers of the model (another ficha's history) are cleared
    const old = [...allValues.keys()].filter((k) => k.startsWith(`${histName}!`)).map((k) => k.slice(histName.length + 1)).filter((r) => splitRef(r)[1] >= 2 && splitRef(r)[0] <= 3);
    for (const r of old) histPatch.set(r, { v: null });
    input.history.forEach((h, i) => {
      const r = i + 2;
      histPatch.set(`A${r}`, { v: h.revision });
      histPatch.set(`B${r}`, { v: h.dateSerial });
      histPatch.set(`C${r}`, { v: h.description });
      histPatch.set(`D${r}`, { v: h.by });
    });
    for (const [ref, p] of histPatch) allValues.set(`${histName}!${ref}`, p.v as FValue);
  }

  const results = evaluateAll(allValues, allFormulas);

  for (const name of model.sheetNames) {
    const path = model.sheetPaths.get(name)!;
    const patch = new Map<string, { v: FValue | FResult; formula?: string }>();
    if (name === model.sheetName) for (const [ref, v] of values) patch.set(ref, { v });
    if (name === histName) for (const [ref, p] of histPatch) patch.set(ref, p);
    for (const [key, f] of allFormulas) {
      if (!key.startsWith(`${name}!`)) continue;
      const ref = key.slice(name.length + 1);
      patch.set(ref, { v: results.get(key) ?? null, formula: f });
    }
    let xml = sheetXml.get(name)!;
    // shared formulas are written out in full on each cell (their children lose the "si" link)
    xml = patchSheet(xml, patch);
    out.set(path, Buffer.from(xml, 'utf8'));
  }
  // history dates need a date format: reuse the style of the model's B2 if it had one (kept by patchSheet)

  // ---- Excel recalculates everything on open; the chain of the model no longer matches the cells
  out.delete('xl/calcChain.xml');
  let ct = out.get('[Content_Types].xml')!.toString('utf8').replace(/<Override PartName="\/xl\/calcChain\.xml"[^>]*\/>/, '');
  const wbRelsPath = 'xl/_rels/workbook.xml.rels';
  out.set(wbRelsPath, Buffer.from(out.get(wbRelsPath)!.toString('utf8').replace(/<Relationship\b[^>]*Target="calcChain\.xml"[^>]*\/>/, ''), 'utf8'));
  let wb = out.get('xl/workbook.xml')!.toString('utf8');
  if (/<calcPr\b/.test(wb)) wb = wb.replace(/<calcPr\b([^>]*?)\/>/, (_, a: string) => `<calcPr${a.replace(/\s+fullCalcOnLoad="[^"]*"/, '')} fullCalcOnLoad="1"/>`);
  else wb = wb.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>');
  out.set('xl/workbook.xml', Buffer.from(wb, 'utf8'));

  // ---- product picture: the model's sample picture is taken out; the ficha's own goes in the picture area
  const drawingPath = model.picture?.drawingPath ?? model.productPicture?.drawingPath;
  if (drawingPath && out.has(drawingPath)) {
    let drawing = out.get(drawingPath)!.toString('utf8');
    if (model.productPicture) {
      let i = -1;
      drawing = drawing.replace(/<xdr:(oneCellAnchor|twoCellAnchor|absoluteAnchor)\b[\s\S]*?<\/xdr:\1>/g, (anchor) => (++i === model.productPicture!.anchorIndex ? '' : anchor));
    }
    const pic = input.picture;
    if (pic && model.picture) {
      const ext = pic.mime === 'image/png' ? 'png' : 'jpeg';
      out.set(`xl/media/ficha_produto.${ext}`, pic.data);
      if (!new RegExp(`<Default Extension="${ext}"`, 'i').test(ct)) ct = ct.replace('<Default ', `<Default Extension="${ext}" ContentType="image/${ext}"/><Default `);
      const relsPath = relsOf(drawingPath);
      const rid = 'rIdFichaProduto';
      const relsXml = out.get(relsPath)?.toString('utf8') ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
      out.set(relsPath, Buffer.from(relsXml.replace(/<Relationship Id="rIdFichaProduto"[^>]*\/>/, '').replace('</Relationships>', `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/ficha_produto.${ext}"/></Relationships>`), 'utf8'));
      const area = model.picture;
      const margin = 6;
      const scale = Math.min((area.w - 2 * margin) / pic.width, (area.h - 2 * margin) / pic.height);
      const w = Math.max(1, Math.round(pic.width * scale)); const h = Math.max(1, Math.round(pic.height * scale));
      const dx = Math.round((area.w - w) / 2); const dy = Math.round((area.h - h) / 2);
      const ids = [...drawing.matchAll(/<xdr:cNvPr id="(\d+)"/g)].map((m) => Number(m[1]));
      const id = Math.max(1, ...ids) + 1;
      const anchor = `<xdr:oneCellAnchor><xdr:from><xdr:col>${area.col}</xdr:col><xdr:colOff>${dx * EMU_PX}</xdr:colOff><xdr:row>${area.row}</xdr:row><xdr:rowOff>${dy * EMU_PX}</xdr:rowOff></xdr:from><xdr:ext cx="${w * EMU_PX}" cy="${h * EMU_PX}"/><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${id}" name="Imagem do produto"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr><xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${w * EMU_PX}" cy="${h * EMU_PX}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:oneCellAnchor>`;
      drawing = drawing.replace(/<\/xdr:wsDr>\s*$/, `${anchor}</xdr:wsDr>`);
      if (!/xmlns:a=/.test(drawing.slice(0, 400))) drawing = drawing.replace('<xdr:wsDr ', '<xdr:wsDr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ');
    }
    out.set(drawingPath, Buffer.from(drawing, 'utf8'));
  }
  out.set('[Content_Types].xml', Buffer.from(ct, 'utf8'));
  // the model's own Revisão sheet is generic; nothing else is touched
  return zip([...out]);
}

/** width and height of a PNG or JPEG */
export function imageSize(buf: Buffer): { width: number; height: number; mime: 'image/png' | 'image/jpeg' } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), mime: 'image/png' };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), mime: 'image/jpeg' };
      i += 2 + len;
    }
  }
  return null;
}

/** reads the ficha values of an already filled file of the same model (to bring the existing fichas into the app) */
export function readFichaValues(model: ParsedModel, buf: Buffer): { values: FichaValues; machine: string | null; matches: number; checked: number } {
  const other = parseModel(buf);
  const xml = other.files.get(other.sheetPath)?.().toString('utf8') ?? '';
  const shared = [...(other.files.get('xl/sharedStrings.xml')?.().toString('utf8') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => richText(m[1]));
  const cells = new Map(sheetCells(xml, shared).map((c) => [c.ref, c]));
  // same model? compare the fixed texts (labels) of the ficha sheet
  let matches = 0; let checked = 0;
  for (const [ref, v] of Object.entries(model.layout.constants)) {
    if (typeof v !== 'string' || v.trim().length < 4) continue;
    checked++;
    const o = cells.get(ref)?.value;
    if (typeof o === 'string' && norm(o) === norm(v)) matches++;
  }
  const values: FichaValues = {};
  for (const f of model.layout.fields) {
    const c = cells.get(f.ref);
    if (!c || c.f !== undefined || c.value === null) continue;
    values[f.ref] = typeof c.value === 'number' ? String(Number(c.value.toPrecision(12))).replace('.', ',') : String(c.value);
  }
  const m = model.layout.auto.machine ? cells.get(model.layout.auto.machine)?.value : null;
  const machine = typeof m === 'string' ? m.replace(/^.*?-\s*/, '').trim() || null : null;
  return { values, machine, matches, checked };
}
