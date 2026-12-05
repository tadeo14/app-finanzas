import { describe, expect, it } from 'vitest';
import { generateInstallments } from './cards';
import { parseCSV } from './csvParse';
import {
  buildCardImportPlan,
  cardImportTemplateCSV,
  detectCardMapping,
  EMPTY_CARD_MAPPING,
  guessInstallmentsColumn,
  installmentsInDescription,
  lastPeriodOf,
  parseInstallmentsText,
  type CardColumnMapping,
  type CardImportOptions,
  type CardPlanInput,
} from './importCardPurchases';
import { looksLikeHeader } from './importMovements';
import type { Card, CardPurchase, Category } from './types';

describe('parseInstallmentsText', () => {
  it.each([
    ['3/12', 3, 12], ['03/12', 3, 12], ['3 de 12', 3, 12], ['Cuota 3/12', 3, 12], ['C.03/12', 3, 12], ['cta 2 de 6', 2, 6], ['1-6', 1, 6],
    ['6', 1, 6], ['12', 1, 12], ['contado', 1, 1], ['Un pago', 1, 1], ['Sin cuotas', 1, 1], ['1/1', 1, 1],
  ])('%s → %i de %i', (text, current, total) => {
    expect(parseInstallmentsText(text)).toEqual({ current, total });
  });

  it.each(['', 'abc', '3/', '/12', '3/12/1', '1234'])('"%s" no se entiende', (text) => {
    expect(parseInstallmentsText(text)).toBeNull();
  });
});

describe('installmentsInDescription', () => {
  it('encuentra la cuota dentro de la descripción solo si dice "cuota"', () => {
    expect(installmentsInDescription('TV SAMSUNG C.03/12')).toEqual({ current: 3, total: 12 });
    expect(installmentsInDescription('Heladera Cuota 2 de 6')).toEqual({ current: 2, total: 6 });
    expect(installmentsInDescription('Pago 12/10')).toBeNull(); // una fecha, no una cuota
    expect(installmentsInDescription('Coto')).toBeNull();
  });
});

describe('detectCardMapping', () => {
  it('reconoce las columnas de un resumen, incluida la de cuotas', () => {
    expect(detectCardMapping(['Fecha', 'Descripción', 'Cuotas', 'Monto', 'Categoría'])).toEqual({
      date: 0, description: 1, installments: 2, amount: 3, category: 4, currency: null,
    });
    expect(detectCardMapping(['Fecha', 'Detalle', 'Plan de cuotas', 'Importe', 'Moneda'])).toMatchObject({ installments: 2, amount: 3, currency: 4 });
  });

  it('sin cuotas ni nada reconocible', () => {
    expect(detectCardMapping(['Fecha', 'Importe'])).toEqual({ ...EMPTY_CARD_MAPPING, date: 0, amount: 1 });
    expect(detectCardMapping(['a', 'b'])).toEqual(EMPTY_CARD_MAPPING);
  });
});

describe('guessInstallmentsColumn', () => {
  it('la columna con "3/12" o "3 de 12" en la mayoría de las filas, sin confundirla con fechas', () => {
    const rows = [['12/10/2026', 'Coto', '1/1', '123,00'], ['05/08/2026', 'TV', '3 de 12', '50,00'], ['01/10/2026', 'Luz', '1/1', '9,00']];
    expect(guessInstallmentsColumn(rows)).toBe(2);
    expect(guessInstallmentsColumn(rows, new Set([2]))).toBeNull();
  });

  it('sin una columna así, null', () => {
    expect(guessInstallmentsColumn([['12/10/2026', 'Coto', '10,00']])).toBeNull();
    expect(guessInstallmentsColumn([])).toBeNull();
  });
});

// ---------- plan ----------

const visa: Card = { id: 'visa', name: 'Visa', defaultClosingDay: 10, defaultDueDay: 20, archived: false };
const categories: Category[] = [
  { id: 'super', name: 'Supermercado', kind: 'expense' },
  { id: 'tec', name: 'Tecnología', kind: 'expense' },
  { id: 'sueldo', name: 'Sueldo', kind: 'income' },
];
const mapping: CardColumnMapping = { date: 0, description: 1, installments: 2, amount: 3, category: 4, currency: null };

const options: CardImportOptions = {
  cardId: 'visa', scope: 'statement', period: '2026-11', amountMeaning: 'installment', purchasesAreNegative: false, currency: 'ARS',
  dateFormat: 'auto', decimal: 'auto', createCategories: true,
};

function plan(csv: string, over: Partial<CardPlanInput> = {}, opts: Partial<CardImportOptions> = {}, map: CardColumnMapping = mapping) {
  const { rows } = parseCSV(csv);
  return buildCardImportPlan({
    rows, firstLine: 2, mapping: map, options: { ...options, ...opts }, card: visa, statements: [], categories,
    existingPurchases: [], existingInstallments: [], ...over,
  });
}

const STATEMENT = `12/10/2026;Coto;1/1;12.345,67;Supermercado
05/08/2026;TV Samsung;3/12;16.666,67;Tecnología
20/10/2026;Spotify;1/1;3.500,00;
15/10/2026;Devolución Coto;1/1;-2.000,00;Supermercado`;

describe('buildCardImportPlan: resumen del mes', () => {
  it('todas las filas caen en el resumen elegido; la cuota 3/12 empieza ahí y la compra sigue 9 meses más', () => {
    const p = plan(STATEMENT);
    expect(p.items.map((i) => i.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    const tv = p.items[1]!.draft!;
    expect(tv).toMatchObject({
      description: 'TV Samsung', installments: 12, startInstallment: 3, amountMode: 'perInstallment', amount: 1_666_667,
      firstPeriodOverride: '2026-11', period: '2026-11', isRefund: false, date: '2026-08-05',
    });
    expect(lastPeriodOf(tv)).toBe('2027-08'); // cuotas 3..12 → noviembre 2026 a agosto 2027
    expect(p.items.every((i) => i.draft!.firstPeriodOverride === '2026-11')).toBe(true);
  });

  it('lo negativo es una devolución, y el total del archivo cuadra con el del resumen', () => {
    const p = plan(STATEMENT);
    expect(p.items[3]!.draft).toMatchObject({ isRefund: true, amount: 200_000, installmentAmount: 200_000 });
    expect(p.counts).toMatchObject({ ok: 4, refunds: 1, withInstallments: 1 });
    // 12.345,67 + 16.666,67 + 3.500,00 − 2.000,00
    expect(p.fileTotals.ARS).toBe(1_234_567 + 1_666_667 + 350_000 - 200_000);
    expect(p.importTotals).toEqual(p.fileTotals);
  });

  it('compras en negativo: se invierte', () => {
    const p = plan('12/10/2026;Coto;1/1;-500,00;\n13/10/2026;Reintegro;1/1;100,00;', {}, { purchasesAreNegative: true });
    expect(p.items.map((i) => i.draft!.isRefund)).toEqual([false, true]);
  });

  it('el monto puede ser el total de la compra: la cuota sale del reparto (la primera lleva el resto)', () => {
    const csv = '05/08/2026;TV;1/3;100.000,00;\n05/08/2026;TV 2;2/3;100.000,00;';
    const p = plan(csv, {}, { amountMeaning: 'total' });
    expect(p.items.map((i) => [i.draft!.amountMode, i.draft!.startInstallment, i.draft!.installmentAmount])).toEqual([
      ['total', 1, 3_333_334], ['total', 2, 3_333_333],
    ]);
  });

  it('una compra de un pago no depende de si el monto es "por cuota" o "total"', () => {
    expect(plan('12/10/2026;Coto;1/1;100,00;', {}, { amountMeaning: 'installment' }).items[0]!.draft!.amountMode).toBe('total');
  });

  it('sin columna de cuotas la toma de la descripción ("C.03/12") o asume un pago', () => {
    const map = { ...mapping, installments: null };
    const p = plan('05/08/2026;TV SAMSUNG C.03/12;;16.666,67;\n12/10/2026;Coto;;100,00;', {}, {}, map);
    expect(p.items.map((i) => [i.draft!.startInstallment, i.draft!.installments])).toEqual([[3, 12], [1, 1]]);
    expect(p.warnings).toEqual([]);
  });

  it('sin columna de cuotas ni cuotas en las descripciones avisa', () => {
    const p = plan('12/10/2026;Coto;;100,00;', {}, {}, { ...mapping, installments: null });
    expect(p.warnings.join(' ')).toContain('no tiene columna de cuotas');
  });

  it('sin fecha en un resumen usa el cierre del resumen; un texto que no es fecha es error', () => {
    const p = plan(';Coto;1/1;100,00;\n31/02/2026;Mala;1/1;100,00;');
    expect(p.items[0]!.draft!.date).toBe('2026-11-10');
    expect(p.items[1]).toMatchObject({ status: 'error', reason: 'Fecha inválida: "31/02/2026".' });
  });

  it('moneda por fila o la elegida', () => {
    const map = { ...mapping, currency: 5 };
    const p = plan('12/10/2026;Hotel;1/1;100,00;;USD\n13/10/2026;Coto;1/1;100,00;;\n14/10/2026;X;1/1;100,00;;EUR', {}, {}, map);
    expect(p.items.map((i) => i.draft?.currency ?? i.reason)).toEqual(['USD', 'ARS', 'Moneda no reconocida: "EUR".']);
    expect(p.fileTotals).toEqual({ ARS: 10_000, USD: 10_000 });
  });

  it('errores con motivo', () => {
    const p = plan('12/10/2026;A;13/12;100,00;\n12/10/2026;B;3/2;100,00;\n12/10/2026;C;xx;100,00;\n12/10/2026;D;1/1;;\n12/10/2026;E;1/1;abc;\n12/10/2026;F;1/1;0;\n12/10/2026;G;1/200;5;');
    expect(p.items.map((i) => i.reason)).toEqual([
      'La cuota 13 no puede ser mayor que el total (12).',
      'La cuota 3 no puede ser mayor que el total (2).',
      'Cuotas inválidas: "xx".',
      'No tiene monto.',
      'Monto inválido: "abc".',
      'El monto es cero.',
      'La cantidad de cuotas tiene que estar entre 1 y 120.',
    ]);
    expect(p.counts.error).toBe(7);
  });

  it('categorías: existentes, nuevas y creación desactivada', () => {
    const csv = '12/10/2026;A;1/1;1,00;supermercado\n12/10/2026;B;1/1;1,00;Mascotas\n12/10/2026;C;1/1;1,00;Sueldo';
    const p = plan(csv);
    expect(p.items.map((i) => i.draft!.category)).toEqual([{ id: 'super' }, { newKey: 'expense||mascotas' }, { newKey: 'expense||sueldo' }]); // Sueldo es de ingresos: no sirve para una compra
    expect(plan(csv, {}, { createCategories: false }).items.map((i) => i.draft!.category)).toEqual([{ id: 'super' }, undefined, undefined]);
  });
});

describe('buildCardImportPlan: lista de compras', () => {
  const list = (csv: string, opts: Partial<CardImportOptions> = {}) =>
    plan(csv, {}, { scope: 'list', amountMeaning: 'total', ...opts });

  it('cada compra cae según su fecha y el cierre de la tarjeta (cierre 10)', () => {
    const p = list('10/10/2026;A;1;100,00;\n11/10/2026;B;1;100,00;\n05/12/2026;C;1;100,00;');
    expect(p.items.map((i) => [i.draft!.period, i.draft!.firstPeriodOverride])).toEqual([['2026-10', undefined], ['2026-11', undefined], ['2026-12', undefined]]);
  });

  it('el monto es el total y las cuotas se reparten: 6 cuotas', () => {
    const p = list('15/10/2026;Heladera;6;600.000,00;');
    expect(p.items[0]!.draft).toMatchObject({ installments: 6, startInstallment: 1, amountMode: 'total', amount: 60_000_000, installmentAmount: 10_000_000, period: '2026-11' });
    expect(lastPeriodOf(p.items[0]!.draft!)).toBe('2027-04');
  });

  it('con cuotas por cuota', () => {
    const p = list('15/10/2026;Heladera;6;100.000,00;', { amountMeaning: 'installment' });
    expect(p.items[0]!.draft).toMatchObject({ amountMode: 'perInstallment', amount: 10_000_000 });
  });

  it('exige fecha y la primera cuota', () => {
    const p = list(';A;1;100,00;\n15/10/2026;B;3/12;100,00;');
    expect(p.items.map((i) => i.reason)).toEqual(['No tiene fecha.', 'En una lista de compras la cuota tiene que ser la primera. Para cuotas ya avanzadas importá el resumen del mes.']);
  });
});

describe('buildCardImportPlan: duplicados', () => {
  const purchase = (extra: Partial<CardPurchase>): CardPurchase => ({
    id: 'tv', cardId: 'visa', date: '2026-08-05', description: 'TV Samsung', categoryId: 'tec', currency: 'ARS', installments: 12,
    amountMode: 'perInstallment', installmentAmount: 1_666_667, totalAmount: 20_000_004, startInstallment: 3, isRefund: false, ...extra,
  });
  // importada del resumen de noviembre: cuotas 3..12 desde 2026-11
  const tv = purchase({});
  const tvInstallments = generateInstallments(tv, '2026-11');
  const existing = { existingPurchases: [tv], existingInstallments: tvInstallments };

  it('reimportar el mismo resumen no agrega nada', () => {
    const p = plan('05/08/2026;TV Samsung;3/12;16.666,67;', existing);
    expect(p.items[0]).toMatchObject({ status: 'duplicate', reason: 'Ya existe esta compra en ese resumen.' });
  });

  it('el resumen del mes siguiente trae la cuota 4/12 de la misma compra: ya está, no se duplica', () => {
    const p = plan('05/09/2026;TV SAMSUNG;4/12;16.666,67;', existing, { period: '2026-12' });
    expect(p.items[0]!.status).toBe('duplicate');
    expect(p.counts).toMatchObject({ ok: 0, duplicate: 1 });
    // y la última cuota también
    expect(plan(';TV Samsung;12/12;16.666,67;', existing, { period: '2027-08' }).items[0]!.status).toBe('duplicate');
  });

  it('la misma descripción en otro resumen que no tiene esa cuota es una compra distinta', () => {
    expect(plan('05/08/2026;TV Samsung;3/12;16.666,67;', existing, { period: '2026-12' }).items[0]!.status).toBe('ok'); // en diciembre le toca la 4
    expect(plan('05/08/2026;TV Samsung;3/6;16.666,67;', existing).items[0]!.status).toBe('ok'); // otro plan de cuotas
    expect(plan('05/08/2026;TV Samsung;3/12;99.999,00;', existing).items[0]!.status).toBe('ok'); // otro monto
  });

  it('tolera el redondeo entre "monto por cuota" y "monto total"', () => {
    const total = purchase({ amountMode: 'total', installmentAmount: undefined, totalAmount: 20_000_000 });
    const items = generateInstallments(total, '2026-11');
    // el resumen muestra la cuota redondeada: 16.666,67 × 12 = 200.000,04 vs 200.000,00
    const p = plan('05/08/2026;TV Samsung;3/12;16.666,67;', { existingPurchases: [total], existingInstallments: items });
    expect(p.items[0]!.status).toBe('duplicate');
  });

  it('una compra de un pago se reconoce por su fecha, y dos filas iguales con una sola existente: una entra', () => {
    const coto = purchase({ id: 'coto', description: 'Coto', date: '2026-10-12', installments: 1, startInstallment: 1, amountMode: 'total', installmentAmount: undefined, totalAmount: 1_234_567 });
    const e = { existingPurchases: [coto], existingInstallments: generateInstallments(coto, '2026-11') };
    const csv = '12/10/2026;Coto;1/1;12.345,67;\n12/10/2026;Coto;1/1;12.345,67;\n13/10/2026;Coto;1/1;12.345,67;';
    expect(plan(csv, e).items.map((i) => i.status)).toEqual(['duplicate', 'ok', 'ok']);
  });

  it('una devolución no se confunde con la compra', () => {
    expect(plan('05/08/2026;TV Samsung;3/12;-16.666,67;', existing).items[0]!.status).toBe('ok');
  });

  it('otra tarjeta: no cuenta', () => {
    const other = { existingPurchases: [{ ...tv, cardId: 'master' }], existingInstallments: tvInstallments };
    expect(plan('05/08/2026;TV Samsung;3/12;16.666,67;', other).items[0]!.status).toBe('ok');
  });
});

describe('plantilla', () => {
  it('se importa sola sin errores y con la cuota 3/12', () => {
    const { rows } = parseCSV(cardImportTemplateCSV());
    expect(looksLikeHeader(rows[0]!)).toBe(true);
    const p = buildCardImportPlan({
      rows: rows.slice(1), firstLine: 2, mapping: detectCardMapping(rows[0]!), options, card: visa, statements: [], categories,
      existingPurchases: [], existingInstallments: [],
    });
    expect(p.counts).toMatchObject({ ok: 3, error: 0, withInstallments: 1 });
  });
});
