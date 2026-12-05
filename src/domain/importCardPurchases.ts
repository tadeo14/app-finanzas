// Importación de compras con tarjeta desde un CSV: el resumen de un mes o una lista de compras. Funciones puras.
// A diferencia de los movimientos de cuenta, una compra en cuotas genera cuotas en varios resúmenes, y un resumen
// muestra la cuota 3/12 de una compra que empezó hace meses: por eso se importa la compra con "cuota inicial".
import { normalizeText } from './accounts';
import { generateInstallments, periodForPurchase, resolveStatement } from './cards';
import { type DateFormat, type DecimalMark, type CategoryRef, type PlanCategory, detectDateFormat, detectMapping, makeCategoryResolver, normalizeDescription, parseAmountText, parseCurrencyText, parseDateText } from './importMovements';
import { splitEvenly } from './money';
import type { Card, CardPurchase, Category, Currency, Installment, Statement } from './types';

export type CardImportField = 'date' | 'description' | 'amount' | 'category' | 'installments' | 'currency';
export type CardColumnMapping = Record<CardImportField, number | null>;
export const EMPTY_CARD_MAPPING: CardColumnMapping = { date: null, description: null, amount: null, category: null, installments: null, currency: null };

export interface CardImportOptions {
  cardId: string;
  /** 'statement': el archivo es el resumen de un mes (todas las filas caen en `period`). 'list': una lista de compras (cada una cae según su fecha). */
  scope: 'statement' | 'list';
  /** Resumen (AAAA-MM) al que pertenece el archivo, si es un resumen. */
  period: string;
  /** Qué es el monto de las filas con cuotas: lo de cada cuota (lo habitual en un resumen) o el total de la compra. */
  amountMeaning: 'installment' | 'total';
  /** Los resúmenes suelen mostrar las compras en positivo; si vienen en negativo se marca. Lo contrario es una devolución. */
  purchasesAreNegative: boolean;
  /** Moneda de las filas que no la indican. */
  currency: Currency;
  dateFormat: DateFormat;
  decimal: DecimalMark;
  createCategories: boolean;
}

// ---------- Cuotas ----------

export interface InstallmentInfo {
  /** Número de la cuota que muestra la fila. */
  current: number;
  /** Cantidad total de cuotas de la compra. */
  total: number;
}

const ONE_PAYMENT = ['contado', 'un pago', '1 pago', 'unico', 'pago unico', 'sin cuotas', 'single'];

/** "3/12", "03 de 12", "Cuota 3/12", "6" (6 cuotas, la primera), "contado". null si no se entiende. */
export function parseInstallmentsText(text: string): InstallmentInfo | null {
  const t = normalizeText(text);
  if (t === '') return null;
  if (ONE_PAYMENT.includes(t)) return { current: 1, total: 1 };
  const pair = /^(?:cuota|cta|c)?\.?\s*0*(\d{1,3})\s*(?:\/|de|-)\s*0*(\d{1,3})$/.exec(t);
  if (pair) return { current: Number(pair[1]), total: Number(pair[2]) };
  const only = /^0*(\d{1,3})$/.exec(t);
  return only ? { current: 1, total: Number(only[1]) } : null;
}

/** Muchos resúmenes traen la cuota dentro de la descripción ("TV SAMSUNG C.03/12"): se exige la palabra para no confundirla con una fecha. */
export function installmentsInDescription(description: string): InstallmentInfo | null {
  const match = /\b(?:cuota|cta|c)\.?\s*0*(\d{1,3})\s*(?:\/|de)\s*0*(\d{1,3})\b/i.exec(normalizeText(description));
  return match ? { current: Number(match[1]), total: Number(match[2]) } : null;
}

const INSTALLMENT_HEADERS = ['cuotas', 'cuota', 'plan de cuotas', 'nro de cuota', 'n de cuota', 'plan', 'installments', 'cuota actual'];

/** Columnas del archivo por el nombre del encabezado (la fecha, descripción, monto, categoría y moneda como en los movimientos). */
export function detectCardMapping(headers: readonly string[]): CardColumnMapping {
  const base = detectMapping(headers);
  const mapping: CardColumnMapping = {
    ...EMPTY_CARD_MAPPING,
    date: base.date, description: base.description, amount: base.amount, category: base.category, currency: base.currency,
  };
  const used = new Set(Object.values(mapping).filter((v): v is number => v !== null));
  const normalized = headers.map((h) => normalizeText(h));
  const index = normalized.findIndex((h, i) => !used.has(i) && (INSTALLMENT_HEADERS.includes(h) || INSTALLMENT_HEADERS.some((s) => h.startsWith(`${s} `))));
  if (index >= 0) mapping.installments = index;
  // sin columna de monto no se puede importar compras con un débito y un crédito sueltos: se usa el que se encuentre
  if (mapping.amount === null && base.debit !== null) mapping.amount = base.debit;
  return mapping;
}

/** Sin encabezado: la columna donde la mayoría de las celdas son "3/12" o "3 de 12" es la de cuotas. */
export function guessInstallmentsColumn(rows: readonly (readonly string[])[], exclude: ReadonlySet<number> = new Set(), sample = 30): number | null {
  const scanned = rows.slice(0, sample);
  const width = Math.max(0, ...scanned.map((r) => r.length));
  const pair = /^\s*\d{1,3}\s*(?:\/|de)\s*\d{1,3}\s*$/i;
  let best: number | null = null;
  let bestScore = 0;
  for (let c = 0; c < width; c++) {
    if (exclude.has(c)) continue;
    const score = scanned.filter((r) => pair.test(r[c] ?? '')).length;
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best !== null && bestScore >= Math.max(1, Math.ceil(scanned.length / 2)) ? best : null;
}

// ---------- El plan ----------

export type CardRowStatus = 'ok' | 'duplicate' | 'error';

export interface CardPurchaseDraft {
  date: string;
  description: string;
  currency: Currency;
  installments: number;
  startInstallment: number;
  amountMode: 'total' | 'perInstallment';
  /** Monto positivo (de cada cuota o total, según `amountMode`). */
  amount: number;
  isRefund: boolean;
  firstPeriodOverride?: string;
  category?: CategoryRef;
  /** Resumen en el que cae la cuota de esta fila. */
  period: string;
  /** Lo que esta fila suma (o resta, si es devolución) al resumen: la cuota. */
  installmentAmount: number;
}

export interface CardPlanItem {
  line: number;
  status: CardRowStatus;
  reason?: string;
  draft?: CardPurchaseDraft;
}

export interface CardImportPlan {
  items: CardPlanItem[];
  newCategories: PlanCategory[];
  warnings: string[];
  counts: { ok: number; duplicate: number; error: number; refunds: number; withInstallments: number };
  /** Suma de las cuotas de todas las filas válidas (con las que ya existen): para comparar con el total del resumen. */
  fileTotals: Record<Currency, number>;
  /** Lo que se suma de verdad (sin los duplicados). */
  importTotals: Record<Currency, number>;
}

export interface CardPlanInput {
  rows: readonly (readonly string[])[];
  firstLine: number;
  mapping: CardColumnMapping;
  options: CardImportOptions;
  card: Pick<Card, 'id' | 'defaultClosingDay' | 'defaultDueDay'>;
  statements: readonly Statement[];
  categories: readonly Category[];
  existingPurchases: readonly CardPurchase[];
  existingInstallments: readonly Installment[];
}

const MAX_INSTALLMENTS = 120;
const MAX_DESCRIPTION = 200;

export function buildCardImportPlan(input: CardPlanInput): CardImportPlan {
  const { rows, mapping, options, card, statements, categories } = input;
  const cell = (row: readonly string[], field: CardImportField): string => (mapping[field] === null ? '' : (row[mapping[field]!] ?? '').trim());

  const dateFormat = options.dateFormat === 'auto' ? detectDateFormat(rows.map((r) => cell(r, 'date'))) : options.dateFormat;
  const resolver = makeCategoryResolver(categories, options.createCategories);
  const statementClosing = resolveStatement(card, statements, options.period).closingDate;

  // las compras que ya están, para no duplicarlas; cada una se puede "usar" una sola vez
  const byIdentity = new Map<string, CardPurchase[]>();
  for (const p of input.existingPurchases) {
    if (p.cardId !== card.id) continue;
    const key = `${normalizeDescription(p.description)}|${p.installments}`;
    byIdentity.set(key, [...(byIdentity.get(key) ?? []), p]);
  }
  const installmentsOf = new Map<string, Installment[]>();
  for (const i of input.existingInstallments) installmentsOf.set(i.purchaseId, [...(installmentsOf.get(i.purchaseId) ?? []), i]);
  const matched = new Set<string>();

  const items: CardPlanItem[] = [];
  rows.forEach((row, index) => {
    const line = input.firstLine + index;
    const fail = (reason: string): void => void items.push({ line, status: 'error', reason });

    // monto y si es compra o devolución
    const amountText = cell(row, 'amount');
    if (mapping.amount === null) return fail('Falta indicar la columna del monto.');
    const parsed = parseAmountText(amountText, options.decimal);
    if (parsed === null) return fail(amountText === '' ? 'No tiene monto.' : `Monto inválido: "${amountText}".`);
    if (parsed === 0) return fail('El monto es cero.');
    const isRefund = (parsed < 0) !== options.purchasesAreNegative;
    const amount = Math.abs(parsed);

    // fecha: en un resumen la fecha no importa para el resumen, así que si falta se usa la del cierre
    const dateText = cell(row, 'date');
    let date: string | null;
    if (dateText === '') {
      if (options.scope === 'list') return fail('No tiene fecha.');
      date = statementClosing;
    } else {
      date = parseDateText(dateText, dateFormat);
      if (date === null) return fail(`Fecha inválida: "${dateText}".`);
    }

    // cuotas
    const description = cell(row, 'description').replace(/\s+/g, ' ').slice(0, MAX_DESCRIPTION);
    const installmentsText = cell(row, 'installments');
    let info: InstallmentInfo | null = { current: 1, total: 1 };
    if (installmentsText !== '') {
      info = parseInstallmentsText(installmentsText);
      if (info === null) return fail(`Cuotas inválidas: "${installmentsText}".`);
    } else {
      info = installmentsInDescription(description) ?? info;
    }
    if (info.total < 1 || info.total > MAX_INSTALLMENTS) return fail(`La cantidad de cuotas tiene que estar entre 1 y ${MAX_INSTALLMENTS}.`);
    if (info.current < 1 || info.current > info.total) return fail(`La cuota ${info.current} no puede ser mayor que el total (${info.total}).`);
    if (options.scope === 'list' && info.current > 1) {
      return fail('En una lista de compras la cuota tiene que ser la primera. Para cuotas ya avanzadas importá el resumen del mes.');
    }

    // moneda
    const currencyText = cell(row, 'currency');
    let currency = options.currency;
    if (currencyText !== '') {
      const fromFile = parseCurrencyText(currencyText);
      if (fromFile === null) return fail(`Moneda no reconocida: "${currencyText}".`);
      currency = fromFile;
    }

    const categoryText = cell(row, 'category');
    const category = categoryText === '' ? undefined : (resolver.resolve(categoryText, 'expense') ?? undefined);

    const amountMode = info.total === 1 || options.amountMeaning === 'total' ? 'total' : 'perInstallment';
    const period = options.scope === 'statement' ? options.period : periodForPurchase(card, statements, date);
    const installmentAmount = amountMode === 'perInstallment' ? amount : splitEvenly(amount, info.total)[info.current - 1]!;
    const draft: CardPurchaseDraft = {
      date, description: description || 'Compra', currency, installments: info.total, startInstallment: info.current, amountMode, amount, isRefund,
      ...(options.scope === 'statement' ? { firstPeriodOverride: options.period } : {}),
      category, period, installmentAmount,
    };

    // ¿ya está? misma descripción y cantidad de cuotas, mismo total (con un margen de redondeo) y una cuota con ese número en ese resumen
    const total = amountMode === 'perInstallment' ? amount * info.total : amount;
    const existing = (byIdentity.get(`${normalizeDescription(draft.description)}|${info.total}`) ?? []).find(
      (p) =>
        !matched.has(p.id) &&
        p.isRefund === isRefund &&
        p.currency === currency &&
        Math.abs(p.totalAmount - total) <= info!.total &&
        (info!.total > 1 || p.date === date) &&
        (installmentsOf.get(p.id) ?? []).some((i) => i.number === info!.current && i.period === period),
    );
    if (existing) {
      matched.add(existing.id);
      items.push({ line, status: 'duplicate', reason: 'Ya existe esta compra en ese resumen.', draft });
    } else {
      items.push({ line, status: 'ok', draft });
    }
  });

  const counts = { ok: 0, duplicate: 0, error: 0, refunds: 0, withInstallments: 0 };
  const fileTotals: Record<Currency, number> = { ARS: 0, USD: 0 };
  const importTotals: Record<Currency, number> = { ARS: 0, USD: 0 };
  for (const item of items) {
    counts[item.status]++;
    const d = item.draft;
    if (!d) continue;
    const signed = d.isRefund ? -d.installmentAmount : d.installmentAmount;
    fileTotals[d.currency] += signed;
    if (item.status === 'ok') {
      importTotals[d.currency] += signed;
      if (d.isRefund) counts.refunds++;
      if (d.installments > 1) counts.withInstallments++;
    }
  }

  const warnings: string[] = [];
  if (options.scope === 'statement' && counts.withInstallments === 0 && counts.ok > 0 && mapping.installments === null) {
    warnings.push('El archivo no tiene columna de cuotas: todas las compras se importan en un pago. Si tienen cuotas, indicá la columna.');
  }
  return { items, newCategories: resolver.created, warnings, counts, fileTotals, importTotals };
}

/** Las cuotas que generaría un borrador (para mostrar hasta cuándo se extiende la compra). */
export function lastPeriodOf(draft: CardPurchaseDraft): string {
  const purchase: CardPurchase = {
    id: 'preview', cardId: 'x', date: draft.date, description: draft.description, categoryId: 'x', currency: draft.currency,
    installments: draft.installments, amountMode: draft.amountMode, totalAmount: draft.amountMode === 'total' ? draft.amount : 0,
    installmentAmount: draft.amountMode === 'perInstallment' ? draft.amount : undefined, startInstallment: draft.startInstallment, isRefund: draft.isRefund,
  };
  const items = generateInstallments(purchase, draft.period, () => 'x');
  return items[items.length - 1]!.period;
}

/** CSV de ejemplo de un resumen de tarjeta. */
export function cardImportTemplateCSV(): string {
  const rows = [
    ['Fecha', 'Descripción', 'Cuotas', 'Monto', 'Categoría'],
    ['12/10/2026', 'Coto', '1/1', '12345,67', 'Supermercado'],
    ['05/08/2026', 'TV Samsung', '3/12', '16666,67', 'Tecnología'],
    ['20/10/2026', 'Spotify', '1/1', '3500,00', 'Suscripciones'],
  ];
  return `﻿${rows.map((r) => r.join(';')).join('\r\n')}\r\n`;
}
