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
  /** parameters of the model's CQI-23 check list (fallback: the critical fields), in the check list's order */
  cqi?: FichaCqiItem[];
}

/** one line of the CQI-23 check list: the nominal field of the ficha and its unit */
export interface FichaCqiItem { ref: string; label: string; unit?: string }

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

// ------------------------------------------------------------------ header fields, defaults, machines, PNs

const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();

/** the header fields every model has (first occurrence: models 17/18 repeat PN and name for the second head) */
export function headerFields(L: Pick<FichaLayout, 'fields'>) {
  const find = (re: RegExp) => L.fields.find((f) => re.test(plain(f.label)));
  return {
    pn: find(/^PART NUMBER/),
    name: find(/^NOME DA PECA/),
    customer: find(/^CLIENTE/),
    cycle: find(/^CICLO$/),
    weight: find(/^PESO$/),
  };
}
/** PN fields with the name field of the same row (17/18 have one per head) */
export function pnNamePairs(L: Pick<FichaLayout, 'fields'>) {
  const row = (ref: string) => Number(/\d+/.exec(ref)![0]);
  const names = L.fields.filter((f) => /^NOME DA PECA/.test(plain(f.label)));
  return L.fields.filter((f) => /^PART NUMBER/.test(plain(f.label))).map((pn) => ({ pn, name: names.find((n) => row(n.ref) === row(pn.ref)) }));
}

/** João, 09/12/2026: every ficha says cycle as in the production plan and weight as in the autocontrole (company wording) */
export const FICHA_CYCLE_TEXT = 'Cfm.Planejamento da Produção';
export const FICHA_WEIGHT_TEXT = 'Conforme AutoControle';
/** the values with the standard cycle and weight texts where they are empty */
export function withFichaDefaults(L: Pick<FichaLayout, 'fields'>, values: FichaValues): FichaValues {
  const h = headerFields(L);
  const out = { ...values };
  if (h.cycle && !(out[h.cycle.ref] ?? '').trim()) out[h.cycle.ref] = FICHA_CYCLE_TEXT;
  if (h.weight && !(out[h.weight.ref] ?? '').trim()) out[h.weight.ref] = FICHA_WEIGHT_TEXT;
  return out;
}

/** machine code as the plant writes it, comparable: "MC-05" → "5", "INJETORA 120 T" → "120T" */
export function fichaMachineKey(code: string): string {
  let k = plain(code).replace(/\s+/g, '').replace(/^MC-?/, '').replace(/^0+(?=\d)/, '');
  const inj = /^(?:INJ|INJECAO|INJETORA)-?(\d{2,4})T?$/.exec(k);
  if (inj) k = `${inj[1]}T`;
  return k;
}
/** the ficha machine (model machine list) of a plant machine: heads 17A/17B use the ficha of 17 */
export function fichaMachineFor(plantCode: string, machines: string[]): string | null {
  const k = fichaMachineKey(plantCode);
  const byKey = new Map(machines.map((m) => [fichaMachineKey(m), m]));
  return byKey.get(k) ?? byKey.get(k.replace(/^(\d+)[A-Z]$/, '$1')) ?? null;
}

const pnPlain = (v: string) => plain(v).replace(/[^0-9A-Z]/g, '');
/** the parts of a ficha PN ("100.01.0598.01 / 100.01.0599.01" lists two) */
export const fichaPnParts = (v: string) => v.split(/\s*[/;,|]\s*|\s+E\s+/i).map(pnPlain).filter((x) => x.length >= 5);
/** the plan's PN is one of the ficha's PNs (the revision letter at the end does not matter: 10001050001B = 10001050001) */
export function samePn(fichaPn: string, pn: string): boolean {
  const base = (x: string) => x.replace(/^(\d{8,})[A-Z]{1,2}$/, '$1');
  const k = base(pnPlain(pn));
  if (!k) return false;
  return fichaPnParts(fichaPn).some((p) => base(p) === k);
}

// ------------------------------------------------------------------ chart of the GRÁFICO tables (only in the app)


/**
 * The GRÁFICO (%) tables of the blow moulding fichas: each line is a PONTO (position on the parison program) and its
 * nominal %. Found from the layout: a "PONTO"/"PNT" label, then in the same row the position field and the value field
 * (the one with tolerance). A line without position field keeps only the value.
 */
export function chartLines(L: Pick<FichaLayout, 'cells' | 'fields'>): { title: string; lines: { pos?: string; value: string; item: string }[] }[] {
  const cellOf = new Map(L.cells.map((c) => [c.ref, c]));
  const fieldCells = L.fields.filter((f) => f.kind === 'number').map((f) => ({ f, c: cellOf.get(f.ref) })).filter((x): x is { f: FichaField; c: FichaLayout['cells'][number] } => !!x.c);
  const labels = L.cells.filter((c) => c.text && /^(PONTO|PNT)$/.test(plain(c.text)));
  const titles = L.cells.filter((c) => c.text && /^GRAFICO/.test(plain(c.text)));
  const groups = new Map<string, { title: string; x: number; lines: { y: number; pos?: string; value: string; item: string }[] }>();
  for (const lab of labels) {
    const mid = lab.y + lab.h / 2;
    const row = fieldCells.filter(({ c }) => c.x >= lab.x + lab.w - 2 && c.x < lab.x + lab.w + 220 && c.y <= mid && c.y + c.h >= mid).sort((a, b) => a.c.x - b.c.x);
    const valIdx = row.findIndex(({ f }) => f.min || f.max);
    if (valIdx < 0) continue;
    const value = row[valIdx].f;
    const pos = valIdx > 0 ? row[valIdx - 1].f : undefined;
    // the title: the nearest GRÁFICO header above whose columns cover the label
    const t = titles.filter((h) => h.y < lab.y && h.x - 80 <= lab.x + lab.w && h.x + h.w + 80 >= lab.x).sort((a, b) => b.y - a.y || Math.abs(a.x - lab.x) - Math.abs(b.x - lab.x))[0];
    const key = `${t?.ref ?? ''}:${lab.x}`;
    const g = groups.get(key) ?? { title: (t?.text ?? 'Gráfico').replace(/\s+/g, ' ').trim(), x: lab.x, lines: [] };
    g.lines.push({ y: lab.y, pos: pos?.ref, value: value.ref, item: (/^(\d+)/.exec(value.label)?.[1]) ?? '' });
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.lines.length >= 3).sort((a, b) => a.x - b.x).map((g) => ({ title: g.title, lines: g.lines.sort((a, b) => a.y - b.y).map(({ y: _y, ...l }) => l) }));
}

// ------------------------------------------------------------------ CQI-23 check list (per shift)

/** P = produção (routine check), L = liberação (after a setup or a long stop) */
export type CqiKind = 'P' | 'L';
export type CqiReason = 'turno' | 'parada' | 'setup' | 'outro';
export const CQI_REASON_LABEL: Record<CqiReason, string> = {
  turno: 'Conferência do turno', parada: 'Retorno de parada de 4 h ou mais', setup: 'Liberação após setup', outro: 'Outra conferência',
};
/** hours of machine stopped that ask for a new CQI (João, 09/12/2026) */
export const CQI_STOP_HOURS = 4;
export interface CqiReading { ref: string; label: string; unit?: string; nom: string; min: number | null; max: number | null; value: string; out?: boolean }

/** the read value is outside the ficha's tolerance (numbers only; texts are never out) */
export function cqiOut(value: string, min: number | null, max: number | null): boolean {
  const v = typedValue('number', value);
  if (typeof v !== 'number') return false;
  return (min !== null && v < min) || (max !== null && v > max);
}

/** the items of the CQI with nominal and limits from the ficha's values */
export function cqiItems(L: FichaLayout, values: FichaValues): Omit<CqiReading, 'value' | 'out'>[] {
  const computed = computeFormulas(L, values);
  const byRef = new Map(L.fields.map((f) => [f.ref, f]));
  const items: FichaCqiItem[] = L.cqi?.length ? L.cqi : L.fields.filter((f) => f.critical && (f.min || f.max)).map((f) => ({ ref: f.ref, label: f.label }));
  return items.map((it) => {
    const f = byRef.get(it.ref);
    const lim = f ? limitsOf(f, computed) : { min: null, max: null };
    return { ref: it.ref, label: it.label, ...(it.unit ? { unit: it.unit } : {}), nom: (values[it.ref] ?? '').trim(), ...lim };
  });
}
