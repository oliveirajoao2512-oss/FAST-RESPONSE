/**
 * Ficha Técnica de Processo (João, 09/12/2026). The company keeps one Excel model per machine group (SGI / IATF 16949,
 * CQI-23). Process technicians fill the parameters in the app, the system writes them into the original model and
 * warns João and Dyego, who upload the file to the SGI. Types and pure rules shared by server and web.
 */
import { evaluateAll, isError, type FResult, type FValue } from './formula.js';

/** cell style of the mirrored sheet, already resolved to CSS-friendly values */
export interface FichaStyle {
  bg?: string;
  color?: string;
  font?: string;
  size?: number;
  b?: 1;
  i?: 1;
  u?: 1;
  h?: 'left' | 'center' | 'right' | 'justify';
  v?: 'top' | 'center' | 'bottom';
  wrap?: 1;
  /** degrees counterclockwise (Excel 1-90), negative clockwise; 255 = stacked */
  rot?: number;
  /** number format code, for display */
  fmt?: string;
}

export interface FichaCell {
  ref: string;
  /** position and size in px */
  x: number;
  y: number;
  w: number;
  h: number;
  s: number;
  /** text shown (formula cells show the evaluated value instead) */
  text?: string;
  formula?: 1;
}

export interface FichaBorder { x1: number; y1: number; x2: number; y2: number; w: number; color: string; dash?: 1 | 2; double?: 1 }

export interface FichaImage { key: string; x: number; y: number; w: number; h: number; product?: 1 }

export type FichaFieldKind = 'number' | 'text' | 'mark';
export interface FichaField {
  ref: string;
  kind: FichaFieldKind;
  label: string;
  /** cells (formulas) with the lower and upper limit computed from this nominal */
  min?: string;
  max?: string;
  /** parameter shaded as critical in the model (controlled every shift by the CQI-23 check list) */
  critical?: 1;
}

export interface FichaLayout {
  sheet: string;
  width: number;
  height: number;
  cells: FichaCell[];
  styles: FichaStyle[];
  borders: FichaBorder[];
  images: FichaImage[];
  fields: FichaField[];
  /** formulas of the sheet, by cell, for the live limits */
  formulas: Record<string, string>;
  /** typed values of the model's non-field cells that formulas may read */
  constants: Record<string, FValue>;
  /** cells the system fills: machine name, revision date, revision number */
  auto: { machine?: string; machinePrefix?: string; date?: string; revision?: string };
  /** area of the product picture, when the model has one */
  picture?: { x: number; y: number; w: number; h: number };
}

export type FichaValues = Record<string, string>;

/** "180" → 180, "2,5" → 2.5, "-" and texts stay as typed, "" → null */
export function typedValue(kind: FichaFieldKind, raw: string | undefined | null): FValue {
  const s = (raw ?? '').trim();
  if (s === '') return null;
  if (kind === 'number') {
    const n = Number(s.replace(/\s/g, '').replace(',', '.'));
    if (/^[-+]?(\d+([.,]\d+)?|[.,]\d+)$/.test(s.replace(/\s/g, '')) && Number.isFinite(n)) return n;
  }
  return s;
}

/** values of every formula of the ficha sheet for the given inputs */
export function computeFormulas(layout: Pick<FichaLayout, 'fields' | 'formulas' | 'constants'>, values: FichaValues): Map<string, FResult> {
  const vals = new Map<string, FValue>();
  for (const [ref, v] of Object.entries(layout.constants)) vals.set(`!${ref}`, v);
  for (const f of layout.fields) vals.set(`!${f.ref}`, typedValue(f.kind, values[f.ref]));
  const forms = new Map(Object.entries(layout.formulas).map(([ref, f]) => [`!${ref}`, f]));
  const out = evaluateAll(vals, forms);
  return new Map([...out].map(([k, v]) => [k.slice(1), v]));
}

export function showValue(v: FResult | undefined): string {
  if (v === null || v === undefined) return '';
  if (isError(v)) return v.error;
  if (typeof v === 'number') return String(Number(v.toPrecision(12))).replace('.', ',');
  if (typeof v === 'boolean') return v ? 'VERDADEIRO' : 'FALSO';
  return v;
}

/** limits of a nominal field (numbers only) */
export function limitsOf(f: FichaField, computed: Map<string, FResult>): { min: number | null; max: number | null } {
  const n = (ref?: string) => {
    const v = ref ? computed.get(ref) : undefined;
    return typeof v === 'number' ? v : null;
  };
  return { min: n(f.min), max: n(f.max) };
}

export interface FichaChange { ref: string; label: string; before: string; after: string; outOfPrevious?: boolean }

/**
 * What changed from one revision to the next. A nominal that moved outside the range (tolerance) of the previous
 * revision is flagged: the process changed beyond what the ficha allowed, so it deserves a look before going to the SGI.
 */
export function diffValues(layout: Pick<FichaLayout, 'fields' | 'formulas' | 'constants'>, before: FichaValues, after: FichaValues): FichaChange[] {
  const prev = computeFormulas(layout, before);
  const out: FichaChange[] = [];
  for (const f of layout.fields) {
    const a = (before[f.ref] ?? '').trim();
    const b = (after[f.ref] ?? '').trim();
    if (a === b) continue;
    const ch: FichaChange = { ref: f.ref, label: f.label, before: a, after: b };
    const nv = typedValue(f.kind, b);
    if (f.kind === 'number' && typeof nv === 'number' && a !== '') {
      const { min, max } = limitsOf(f, prev);
      if ((min !== null && nv < min) || (max !== null && nv > max)) ch.outOfPrevious = true;
    }
    out.push(ch);
  }
  return out;
}

/** who may fill fichas: the administrator always; once released, process technicians, the Processos area and the plant manager */
export const canEditFichas = (a: { role: string }, areaSlug: string | null | undefined, released = false) =>
  a.role === 'admin' || (released && (a.role === 'tecnico_processo' || a.role === 'plant_manager' || areaSlug === 'processos'));
/** who manages the models (upload a new version, machines of each model): the administrator */
export const canManageFichaModels = (a: { role: string }) => a.role === 'admin';

export const MAX_FICHA_IMAGE = 4 * 1024 * 1024;
