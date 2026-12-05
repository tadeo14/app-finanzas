import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import ColumnMapper, { type MapperField } from '../../components/import/ColumnMapper';
import { FileStep, plural, ProblemList, ResultPanel, Stat } from '../../components/import/parts';
import { readCsvFile } from '../../components/import/readCsv';
import { ErrorList, Field, inputClass, PrimaryButton, Segmented } from '../../components/ui';
import { periodForPurchase, resolveStatement } from '../../domain/cards';
import { addMonths, formatDate, formatPeriod, today } from '../../domain/dates';
import {
  buildCardImportPlan,
  cardImportTemplateCSV,
  detectCardMapping,
  EMPTY_CARD_MAPPING,
  guessInstallmentsColumn,
  lastPeriodOf,
  type CardColumnMapping,
  type CardImportField,
  type CardImportOptions,
  type CardPlanItem,
} from '../../domain/importCardPurchases';
import { guessMappingFromData, type DateFormat, type DecimalMark } from '../../domain/importMovements';
import { formatMoney } from '../../domain/money';
import type { Currency } from '../../domain/types';
import { ValidationError } from '../../db/errors';
import { downloadFile } from '../../db/files';
import { importCardPurchases, undoImport, type ImportResult } from '../../db/importRepo';
import { db } from '../../db/schema';
import { useCards, useCategories, useInstallments, usePurchases, useStatements } from '../../hooks/useData';

type Scope = CardImportOptions['scope'];

interface Loaded {
  name: string;
  rows: string[][];
  delimiter: string;
}

/** Lo mínimo para importar: el monto, y la fecha solo cuando no es un resumen (en un resumen se usa la del cierre). */
const isResolved = (m: CardColumnMapping, scope: Scope): boolean => m.amount !== null && (m.date !== null || scope === 'statement');

function initialMapping(rows: string[][], header: boolean): CardColumnMapping {
  const byHeader = header ? detectCardMapping(rows[0] ?? []) : EMPTY_CARD_MAPPING;
  const data = header ? rows.slice(1) : rows;
  const guessed = guessMappingFromData(data);
  const used = new Set(Object.values(byHeader).filter((v): v is number => v !== null));
  const merged = { ...byHeader };
  for (const field of ['date', 'amount', 'description'] as const) {
    const guess = guessed[field];
    // la adivinanza por contenido solo completa lo que el encabezado no resolvió y no pisa columnas ya usadas
    if (merged[field] === null && typeof guess === 'number' && !used.has(guess)) {
      merged[field] = guess;
      used.add(guess);
    }
  }
  if (merged.installments === null) merged.installments = guessInstallmentsColumn(data, used);
  return merged;
}

function recap(m: CardColumnMapping, headers: string[]): string {
  const name = (i: number | null) => (i === null ? null : headers[i] || `columna ${i + 1}`);
  return [['Fecha', m.date], ['Descripción', m.description], ['Cuotas', m.installments], ['Monto', m.amount], ['Categoría', m.category], ['Moneda', m.currency]]
    .filter(([, i]) => i !== null)
    .map(([label, i]) => `${label}: ${name(i as number)}`)
    .join(' · ');
}

export default function ImportarTarjeta() {
  const allCards = useCards();
  const cards = useMemo(() => (allCards ?? []).filter((c) => !c.archived), [allCards]);
  const statements = useStatements();
  const purchases = usePurchases();
  const installments = useInstallments();
  const categories = useCategories();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [mapping, setMapping] = useState<CardColumnMapping>(EMPTY_CARD_MAPPING);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [cardId, setCardId] = useState('');
  const [scope, setScope] = useState<Scope>('statement');
  const [period, setPeriod] = useState('');
  const [amountMeaning, setAmountMeaning] = useState<CardImportOptions['amountMeaning']>();
  const [purchasesAreNegative, setPurchasesAreNegative] = useState(false);
  const [currency, setCurrency] = useState<Currency>('ARS');
  const [dateFormat, setDateFormat] = useState<DateFormat>('auto');
  const [decimal, setDecimal] = useState<DecimalMark>('auto');
  const [createCategories, setCreateCategories] = useState(true);
  const [includeDuplicates, setIncludeDuplicates] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<(ImportResult & { undone?: number }) | null>(null);

  // por defecto, la tarjeta de la última compra cargada; si no hay, la primera
  const lastCard = purchases && [...purchases].sort((a, b) => b.date.localeCompare(a.date))[0]?.cardId;
  const card = cards.find((c) => c.id === cardId) ?? cards.find((c) => c.id === lastCard) ?? cards[0];
  const cardStatements = useMemo(() => (statements ?? []).filter((s) => s.cardId === card?.id), [statements, card?.id]);

  // el resumen que más se importa es el último que cerró (el que acaba de llegar)
  const currentPeriod = card ? periodForPurchase(card, cardStatements, today()) : '';
  const periodChoice = period || (currentPeriod ? addMonths(currentPeriod, -1) : '');
  const periodOptions = currentPeriod ? Array.from({ length: 11 }, (_, i) => addMonths(currentPeriod, i - 8)).reverse() : [];
  const statementDates = card && periodChoice ? resolveStatement(card, cardStatements, periodChoice) : null;
  const meaning = amountMeaning ?? (scope === 'statement' ? 'installment' : 'total');

  function applyMapping(rows: string[][], header: boolean) {
    const detected = initialMapping(rows, header);
    setMapping(detected);
    setColumnsOpen(!isResolved(detected, scope));
  }

  async function handleFile(file: File | undefined) {
    setResult(null);
    setErrors([]);
    if (!file) return;
    const read = await readCsvFile(file);
    if (!read.ok) {
      setLoaded(null);
      return setErrors([read.error]);
    }
    setLoaded({ name: read.name, rows: read.rows, delimiter: read.delimiter });
    setHasHeader(read.header);
    applyMapping(read.rows, read.header);
    setIncludeDuplicates(false);
  }

  function toggleHeader(value: boolean) {
    setHasHeader(value);
    if (loaded) applyMapping(loaded.rows, value);
  }

  const dataRows = useMemo(() => (loaded ? (hasHeader ? loaded.rows.slice(1) : loaded.rows) : []), [loaded, hasHeader]);
  const plan = useMemo(
    () =>
      loaded && card && purchases && installments && periodChoice
        ? buildCardImportPlan({
            rows: dataRows,
            firstLine: hasHeader ? 2 : 1,
            mapping,
            options: { cardId: card.id, scope, period: periodChoice, amountMeaning: meaning, purchasesAreNegative, currency, dateFormat, decimal, createCategories },
            card,
            statements: cardStatements,
            categories,
            existingPurchases: purchases.filter((p) => p.cardId === card.id),
            existingInstallments: installments.filter((i) => i.cardId === card.id),
          })
        : null,
    [loaded, card, purchases, installments, periodChoice, dataRows, hasHeader, mapping, scope, meaning, purchasesAreNegative, currency, dateFormat, decimal, createCategories, cardStatements, categories],
  );

  const toImport = plan ? plan.counts.ok + (includeDuplicates ? plan.counts.duplicate : 0) : 0;
  const headers = loaded ? (hasHeader ? loaded.rows[0]! : loaded.rows[0]!.map((_, i) => `Columna ${i + 1}`)) : [];
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const fields: MapperField<CardImportField>[] = [
    { field: 'date', label: 'Fecha', optional: scope === 'statement', hint: scope === 'statement' ? 'En un resumen la fecha es opcional: todas las compras caen en el resumen que elijas.' : undefined },
    { field: 'description', label: 'Descripción', optional: true },
    { field: 'installments', label: 'Cuotas', optional: true, hint: 'Con formato 3/12, "3 de 12" o la cantidad de cuotas. Si no hay columna, se busca en la descripción ("C.03/12") o se toma un pago.' },
    { field: 'amount', label: 'Monto' },
    { field: 'category', label: 'Categoría', optional: true },
    { field: 'currency', label: 'Moneda', optional: true },
  ];

  async function handleImport() {
    if (!plan || !card) return;
    setSaving(true);
    setErrors([]);
    try {
      setResult(await importCardPurchases(db, card.id, plan, { includeDuplicates }));
      setLoaded(null);
    } catch (error) {
      setErrors(error instanceof ValidationError ? error.errors : ['No se pudo importar. No se guardó nada.']);
    } finally {
      setSaving(false);
    }
  }

  async function handleUndo() {
    if (!result || !window.confirm('¿Deshacer la importación? Se borran las compras que se importaron, con sus cuotas.')) return;
    const undone = await undoImport(db, result.importId, result.createdCategoryIds);
    setResult({ ...result, undone });
  }

  if (allCards === undefined) return null;

  return (
    <>
      {cards.length === 0 && (
        <p className="rounded-xl bg-amber-950/50 p-3 text-sm text-amber-200">
          Para importar compras primero agregá una tarjeta en <Link to="/tarjetas" className="underline">Tarjetas</Link>.
        </p>
      )}

      {result ? (
        <ResultPanel
          imported={result.imported} undone={result.undone} noun="compra" nouns="compras" createdCategories={result.createdCategoryIds.length}
          link={card ? `/tarjetas/${card.id}` : '/tarjetas'} linkLabel="Ver la tarjeta" onUndo={() => void handleUndo()} onAgain={() => setResult(null)}
        />
      ) : (
        <>
          <p className="mb-4 text-sm text-slate-400">
            Cargá las compras de tu tarjeta desde el CSV del resumen o desde una lista tuya. Las compras en cuotas se reparten solas en los resúmenes
            siguientes. Antes de guardar vas a ver una vista previa.
          </p>
          <FileStep
            disabled={cards.length === 0}
            onFile={(f) => void handleFile(f)}
            help="Tiene que ser un CSV (si lo tenés en Excel: Archivo → Guardar como → CSV). Los PDF no se leen: tendrías que pasar el resumen a una planilla antes. Cada fila es una compra; si tiene cuotas, que diga 3/12."
            onTemplate={() => downloadFile('plantilla-compras-tarjeta.csv', 'text/csv', cardImportTemplateCSV())}
          />
        </>
      )}

      <div className="mt-3"><ErrorList errors={errors} /></div>

      {loaded && !result && card && (
        <div className="mt-3 space-y-3">
          <ColumnMapper
            fileName={loaded.name} delimiter={loaded.delimiter} rowCount={dataRows.length} headers={headers} fields={fields}
            mapping={mapping} onChange={setMapping} hasHeader={hasHeader} onHeaderChange={toggleHeader}
            resolved={isResolved(mapping, scope)} recap={recap(mapping, headers)} open={columnsOpen} onOpenChange={setColumnsOpen}
          />

          <section className="space-y-4 rounded-xl bg-slate-900 p-4">
            <h2 className="font-medium">3. Opciones</h2>
            <Field label="Tarjeta">
              <select className={inputClass} value={card.id} onChange={(e) => { setCardId(e.target.value); setPeriod(''); }}>
                {cards.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>

            <Field label="Este archivo es" group>
              <Segmented<Scope>
                value={scope}
                onChange={(value) => { setScope(value); setAmountMeaning(undefined); setColumnsOpen(!isResolved(mapping, value)); }}
                options={[{ value: 'statement', label: 'Un resumen del mes' }, { value: 'list', label: 'Una lista de compras' }]}
              />
            </Field>

            {scope === 'statement' ? (
              <div>
                <Field label="¿De qué resumen?">
                  <select className={inputClass} value={periodChoice} onChange={(e) => setPeriod(e.target.value)}>
                    {periodOptions.map((p) => <option key={p} value={p}>{formatPeriod(p)}</option>)}
                  </select>
                </Field>
                {statementDates && (
                  <p className="mt-1 text-xs text-slate-500">
                    Cierra el {formatDate(statementDates.closingDate)} y vence el {formatDate(statementDates.dueDate)}. Todas las compras del archivo caen en este resumen; las cuotas
                    siguientes, en los meses que vienen.
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs text-slate-500">Cada compra cae en el resumen que le corresponde según su fecha y el cierre de la tarjeta.</p>
            )}

            <Field label="En las compras en cuotas, el monto es">
              <select className={inputClass} value={meaning} onChange={(e) => setAmountMeaning(e.target.value as CardImportOptions['amountMeaning'])}>
                <option value="installment">El de cada cuota</option>
                <option value="total">El total de la compra</option>
              </select>
            </Field>

            <div className="grid grid-cols-3 gap-3">
              <Field label="Moneda">
                <select className={inputClass} value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>
                  <option value="ARS">Pesos</option>
                  <option value="USD">Dólares</option>
                </select>
              </Field>
              <Field label="Fecha">
                <select className={inputClass} value={dateFormat} onChange={(e) => setDateFormat(e.target.value as DateFormat)}>
                  <option value="auto">Auto</option>
                  <option value="dmy">D/M/A</option>
                  <option value="mdy">M/D/A</option>
                  <option value="ymd">A-M-D</option>
                </select>
              </Field>
              <Field label="Decimales">
                <select className={inputClass} value={decimal} onChange={(e) => setDecimal(e.target.value as DecimalMark)}>
                  <option value="auto">Auto</option>
                  <option value="comma">Coma</option>
                  <option value="dot">Punto</option>
                </select>
              </Field>
            </div>

            <label className="flex items-center gap-3 text-sm text-slate-300">
              <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={purchasesAreNegative} onChange={(e) => setPurchasesAreNegative(e.target.checked)} />
              Las compras vienen en negativo (los montos positivos serían devoluciones)
            </label>
            <label className="flex items-center gap-3 text-sm text-slate-300">
              <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={createCategories} onChange={(e) => setCreateCategories(e.target.checked)} />
              Crear las categorías que no existan
            </label>
          </section>

          {plan && (
            <section className="space-y-3 rounded-xl bg-slate-900 p-4" aria-label="Vista previa">
              <h2 className="font-medium">4. Vista previa</h2>
              <ul className="grid grid-cols-2 gap-2 text-sm">
                <Stat label="para importar" hint={`${plan.counts.withInstallments} en cuotas · ${plan.counts.refunds} ${plural(plan.counts.refunds, 'devolución', 'devoluciones')}`}>{plan.counts.ok}</Stat>
                <Stat label={plural(plan.counts.duplicate, 'ya existe', 'ya existen')} hint="se saltean">{plan.counts.duplicate}</Stat>
                <Stat label={plural(plan.counts.error, 'con error', 'con errores')} hint="no se importan" alert={plan.counts.error > 0}>{plan.counts.error}</Stat>
              </ul>

              {(['ARS', 'USD'] as const).filter((c) => plan.fileTotals[c] !== 0).map((c) => (
                <div key={c} className="rounded-lg bg-slate-800 p-3 text-sm">
                  <p className="text-xs text-slate-400">{scope === 'statement' ? `Total del archivo en este resumen (${c === 'ARS' ? 'pesos' : 'dólares'})` : `Suma de las primeras cuotas (${c === 'ARS' ? 'pesos' : 'dólares'})`}</p>
                  <p className="text-lg font-semibold tabular-nums">{formatMoney(plan.fileTotals[c], c)}</p>
                  {scope === 'statement' && <p className="text-xs text-slate-500">Tiene que coincidir con el total de tu resumen. Si no, revisá las filas con error o los duplicados.</p>}
                </div>
              ))}

              {plan.warnings.map((w) => <p key={w} role="status" className="rounded-lg bg-amber-950/50 p-2 text-xs text-amber-200">{w}</p>)}
              {plan.newCategories.length > 0 && (
                <p className="text-xs text-slate-400">
                  Se van a crear {plan.newCategories.length} {plural(plan.newCategories.length, 'categoría', 'categorías')}:{' '}
                  {plan.newCategories.slice(0, 6).map((c) => c.name).join(', ')}{plan.newCategories.length > 6 ? '…' : ''}.
                </p>
              )}
              {plan.items.some((i) => i.status !== 'error' && !i.draft?.category) && (
                <p className="text-xs text-slate-500">Las compras sin categoría se cargan en «Otros»; después podés cambiarlas.</p>
              )}

              <PreviewList items={plan.items.filter((i) => i.status === 'ok').slice(0, 6)} categoryName={categoryName} newCategoryName={new Map(plan.newCategories.map((c) => [c.key, c.name]))} />
              <ProblemList items={plan.items.filter((i) => i.status === 'error')} />

              {plan.counts.duplicate > 0 && (
                <label className="flex items-center gap-3 text-sm text-slate-300">
                  <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={includeDuplicates} onChange={(e) => setIncludeDuplicates(e.target.checked)} />
                  {plan.counts.duplicate === 1 ? 'Importar también la que ya existe' : `Importar también las ${plan.counts.duplicate} que ya existen`}
                </label>
              )}

              <p className="text-xs text-slate-500">Esto <strong>suma</strong> compras: no borra ni cambia las que ya tenés. Si querés estar tranquilo, exportá antes un <Link to="/mas/backup" className="underline">backup</Link>.</p>
              <PrimaryButton type="button" disabled={saving || toImport === 0} onClick={() => void handleImport()}>
                {toImport === 0 ? 'No hay compras para importar' : `Importar ${toImport} ${plural(toImport, 'compra', 'compras')}`}
              </PrimaryButton>
            </section>
          )}
        </div>
      )}
    </>
  );
}

function PreviewList({ items, categoryName, newCategoryName }: { items: CardPlanItem[]; categoryName: Map<string, string>; newCategoryName: Map<string, string> }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Primeras compras</h3>
      <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg bg-slate-800/50">
        {items.map((item) => {
          const d = item.draft!;
          const category = d.category ? ('id' in d.category ? categoryName.get(d.category.id) : `${newCategoryName.get(d.category.newKey) ?? ''} (nueva)`) : undefined;
          const cuotas = d.installments > 1 ? `cuota ${d.startInstallment}/${d.installments} · hasta ${formatPeriod(lastPeriodOf(d))}` : '1 pago';
          return (
            <li key={item.line} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate">{d.description}</span>
                <span className="block truncate text-xs text-slate-500">{cuotas}{category ? ` · ${category}` : ''}</span>
              </span>
              <span className={`shrink-0 font-medium tabular-nums ${d.isRefund ? 'text-emerald-400' : ''}`}>
                {d.isRefund ? '+' : '-'}{formatMoney(d.installmentAmount, d.currency)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
