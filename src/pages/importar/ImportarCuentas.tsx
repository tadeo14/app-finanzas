import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import ColumnMapper, { type MapperField } from '../../components/import/ColumnMapper';
import { FileStep, plural, ProblemList, ResultPanel, Stat } from '../../components/import/parts';
import { readCsvFile } from '../../components/import/readCsv';
import { ErrorList, Field, inputClass, PrimaryButton } from '../../components/ui';
import { formatDate } from '../../domain/dates';
import {
  buildImportPlan,
  detectMapping,
  EMPTY_MAPPING,
  guessMappingFromData,
  importTemplateCSV,
  type ColumnMapping,
  type DateFormat,
  type DecimalMark,
  type ImportField,
  type ImportOptions,
  type PlanItem,
} from '../../domain/importMovements';
import { formatMoney } from '../../domain/money';
import { ValidationError } from '../../db/errors';
import { downloadFile } from '../../db/files';
import { importMovements, undoImport, type ImportResult } from '../../db/importRepo';
import { db } from '../../db/schema';
import { useAccounts, useCategories, useTransactions } from '../../hooks/useData';

const FIELDS: MapperField<ImportField>[] = [
  { field: 'date', label: 'Fecha' },
  { field: 'description', label: 'Descripción', optional: true },
  { field: 'amount', label: 'Monto', hint: 'Si el archivo separa débitos y créditos, dejalo sin columna y completá esos dos.' },
  { field: 'category', label: 'Categoría', optional: true },
  { field: 'type', label: 'Tipo (gasto / ingreso)', optional: true, hint: 'Si no hay, el signo del monto decide: negativo es gasto.' },
  { field: 'account', label: 'Cuenta', optional: true },
  { field: 'currency', label: 'Moneda', optional: true },
  { field: 'debit', label: 'Débito (gastos)', optional: true },
  { field: 'credit', label: 'Crédito (ingresos)', optional: true },
];

interface Loaded {
  name: string;
  rows: string[][];
  delimiter: string;
}

/** Lo mínimo para poder importar: una fecha y algún monto. */
const isResolved = (m: ColumnMapping): boolean => m.date !== null && (m.amount !== null || m.debit !== null || m.credit !== null);

/** Columnas según el encabezado y, lo que no se reconoce, por el contenido. */
function initialMapping(rows: string[][], header: boolean): ColumnMapping {
  const byHeader = header ? detectMapping(rows[0] ?? []) : EMPTY_MAPPING;
  const guessed = guessMappingFromData(header ? rows.slice(1) : rows);
  const used = new Set(Object.values(byHeader).filter((v): v is number => v !== null));
  const merged = { ...byHeader };
  for (const field of ['date', 'amount', 'description'] as const) {
    const guess = guessed[field];
    // la adivinanza por contenido solo completa lo que el encabezado no resolvió y no pisa columnas ya usadas
    if (merged[field] === null && typeof guess === 'number' && !used.has(guess) && !(field === 'amount' && (byHeader.debit !== null || byHeader.credit !== null))) {
      merged[field] = guess;
      used.add(guess);
    }
  }
  return merged;
}

/** "Fecha: Fecha · Monto: Importe · …" con lo que se detectó, para confirmar de un vistazo. */
function recap(m: ColumnMapping, headers: string[]): string {
  const name = (i: number | null) => (i === null ? null : headers[i] || `columna ${i + 1}`);
  return [
    ['Fecha', m.date], ['Monto', m.amount], ['Débito', m.debit], ['Crédito', m.credit], ['Descripción', m.description], ['Categoría', m.category], ['Tipo', m.type], ['Cuenta', m.account],
  ]
    .filter(([, i]) => i !== null)
    .map(([label, i]) => `${label}: ${name(i as number)}`)
    .join(' · ');
}

export default function ImportarCuentas() {
  const allAccounts = useAccounts();
  const accounts = useMemo(() => (allAccounts ?? []).filter((a) => !a.archived), [allAccounts]);
  const categories = useCategories();
  const existing = useTransactions();

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [hasHeader, setHasHeader] = useState(true);
  const [mapping, setMapping] = useState<ColumnMapping>(EMPTY_MAPPING);
  const [options, setOptions] = useState<Omit<ImportOptions, 'defaultAccountId'>>({ dateFormat: 'auto', decimal: 'auto', expensesArePositive: false, createCategories: true });
  const [accountId, setAccountId] = useState('');
  const [includeDuplicates, setIncludeDuplicates] = useState(false);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<(ImportResult & { undone?: number }) | null>(null);

  // por defecto, la cuenta del último movimiento cargado (igual que al cargar uno a mano); si no hay, la primera
  const lastUsed = existing?.[0]?.accountId;
  const defaultAccountId = accountId || accounts.find((a) => a.id === lastUsed)?.id || accounts[0]?.id || '';

  function applyMapping(rows: string[][], header: boolean) {
    const detected = initialMapping(rows, header);
    setMapping(detected);
    setColumnsOpen(!isResolved(detected)); // se muestran solo si la detección no alcanzó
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
      loaded && existing
        ? buildImportPlan({
            rows: dataRows,
            firstLine: hasHeader ? 2 : 1,
            mapping,
            options: { ...options, defaultAccountId },
            accounts,
            categories,
            existing,
          })
        : null,
    [loaded, existing, dataRows, hasHeader, mapping, options, defaultAccountId, categories, accounts],
  );

  const toImport = plan ? plan.counts.ok + (includeDuplicates ? plan.counts.duplicate : 0) : 0;
  const headers = loaded ? (hasHeader ? loaded.rows[0]! : loaded.rows[0]!.map((_, i) => `Columna ${i + 1}`)) : [];
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const accountName = new Map(accounts.map((a) => [a.id, a.name]));

  async function handleImport() {
    if (!plan) return;
    setSaving(true);
    setErrors([]);
    try {
      setResult(await importMovements(db, plan, { includeDuplicates }));
      setLoaded(null);
    } catch (error) {
      setErrors(error instanceof ValidationError ? error.errors : ['No se pudo importar. No se guardó nada.']);
    } finally {
      setSaving(false);
    }
  }

  async function handleUndo() {
    if (!result || !window.confirm('¿Deshacer la importación? Se borran los movimientos que se importaron.')) return;
    const undone = await undoImport(db, result.importId, result.createdCategoryIds);
    setResult({ ...result, undone });
  }

  return (
    <>
      {accounts.length === 0 && (
        <p className="rounded-xl bg-amber-950/50 p-3 text-sm text-amber-200">
          Para importar primero creá una cuenta en <Link to="/mas/cuentas" className="underline">Más → Cuentas</Link>.
        </p>
      )}

      {result ? (
        <ResultPanel
          imported={result.imported} undone={result.undone} noun="movimiento" nouns="movimientos" createdCategories={result.createdCategoryIds.length}
          link="/movimientos" linkLabel="Ver movimientos" onUndo={() => void handleUndo()} onAgain={() => setResult(null)}
        />
      ) : (
        <>
          <p className="mb-4 text-sm text-slate-400">
            Cargá de una vez una lista de gastos e ingresos desde un archivo CSV (por ejemplo, el de tu banco o una planilla tuya).
            Antes de guardar vas a ver una vista previa.
          </p>
          <FileStep
            disabled={accounts.length === 0}
            onFile={(f) => void handleFile(f)}
            help="¿Tenés un Excel? Guardalo como CSV (Archivo → Guardar como / Descargar → CSV). Las transferencias y las cuotas de tarjeta no se importan acá: las compras con tarjeta se importan en la otra pestaña."
            onTemplate={() => downloadFile('plantilla-movimientos.csv', 'text/csv', importTemplateCSV())}
          />
        </>
      )}

      <div className="mt-3"><ErrorList errors={errors} /></div>

      {loaded && !result && (
        <div className="mt-3 space-y-3">
          <ColumnMapper
            fileName={loaded.name} delimiter={loaded.delimiter} rowCount={dataRows.length} headers={headers} fields={FIELDS}
            mapping={mapping} onChange={setMapping} hasHeader={hasHeader} onHeaderChange={toggleHeader}
            resolved={isResolved(mapping)} recap={recap(mapping, headers)} open={columnsOpen} onOpenChange={setColumnsOpen}
          />

          <section className="space-y-4 rounded-xl bg-slate-900 p-4">
            <h2 className="font-medium">3. Opciones</h2>
            <Field label="Cuenta a la que se importa">
              <select className={inputClass} value={defaultAccountId} onChange={(e) => setAccountId(e.target.value)}>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>)}
              </select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Formato de fecha">
                <select className={inputClass} value={options.dateFormat} onChange={(e) => setOptions({ ...options, dateFormat: e.target.value as DateFormat })}>
                  <option value="auto">Automático</option>
                  <option value="dmy">Día/mes/año</option>
                  <option value="mdy">Mes/día/año</option>
                  <option value="ymd">Año-mes-día</option>
                </select>
              </Field>
              <Field label="Decimales con">
                <select className={inputClass} value={options.decimal} onChange={(e) => setOptions({ ...options, decimal: e.target.value as DecimalMark })}>
                  <option value="auto">Automático</option>
                  <option value="comma">Coma (1.234,56)</option>
                  <option value="dot">Punto (1,234.56)</option>
                </select>
              </Field>
            </div>
            {mapping.type === null && mapping.amount !== null && (
              <label className="flex items-center gap-3 text-sm text-slate-300">
                <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={options.expensesArePositive} onChange={(e) => setOptions({ ...options, expensesArePositive: e.target.checked })} />
                En este archivo los gastos vienen en positivo
              </label>
            )}
            <label className="flex items-center gap-3 text-sm text-slate-300">
              <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={options.createCategories} onChange={(e) => setOptions({ ...options, createCategories: e.target.checked })} />
              Crear las categorías que no existan
            </label>
          </section>

          {plan && (
            <section className="space-y-3 rounded-xl bg-slate-900 p-4" aria-label="Vista previa">
              <h2 className="font-medium">4. Vista previa</h2>
              <ul className="grid grid-cols-2 gap-2 text-sm">
                <Stat label="para importar" hint={`${plan.counts.expense} gastos · ${plan.counts.income} ingresos`}>{plan.counts.ok}</Stat>
                <Stat label={plural(plan.counts.duplicate, 'ya existe', 'ya existen')} hint="se saltean">{plan.counts.duplicate}</Stat>
                <Stat label={plural(plan.counts.error, 'con error', 'con errores')} hint="no se importan" alert={plan.counts.error > 0}>{plan.counts.error}</Stat>
                <Stat label={plural(plan.counts.skipped, 'salteada', 'salteadas')} hint="transferencias y cuotas">{plan.counts.skipped}</Stat>
              </ul>

              {(plan.totals.ARS.expense + plan.totals.ARS.income > 0 || plan.totals.USD.expense + plan.totals.USD.income > 0) && (
                <p className="text-sm text-slate-300">
                  {(['ARS', 'USD'] as const).filter((c) => plan.totals[c].expense + plan.totals[c].income > 0).map((c) => (
                    <span key={c} className="block tabular-nums">
                      Gastos {formatMoney(plan.totals[c].expense, c)} · Ingresos {formatMoney(plan.totals[c].income, c)}
                    </span>
                  ))}
                </p>
              )}

              {plan.warnings.map((w) => <p key={w} role="status" className="rounded-lg bg-amber-950/50 p-2 text-xs text-amber-200">{w}</p>)}
              {plan.newCategories.length > 0 && (
                <p className="text-xs text-slate-400">
                  Se van a crear {plan.newCategories.length} {plural(plan.newCategories.length, 'categoría', 'categorías')}:{' '}
                  {plan.newCategories.slice(0, 6).map((c) => c.name).join(', ')}{plan.newCategories.length > 6 ? '…' : ''}.
                </p>
              )}

              <PreviewList items={plan.items.filter((i) => i.status === 'ok').slice(0, 6)} categoryName={categoryName} newCategoryName={new Map(plan.newCategories.map((c) => [c.key, c.name]))} accountName={accountName} accounts={accounts.length} />
              <ProblemList items={plan.items.filter((i) => i.status === 'error' || i.status === 'skipped')} />

              {plan.counts.duplicate > 0 && (
                <label className="flex items-center gap-3 text-sm text-slate-300">
                  <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={includeDuplicates} onChange={(e) => setIncludeDuplicates(e.target.checked)} />
                  {plan.counts.duplicate === 1 ? 'Importar también el que ya existe' : `Importar también los ${plan.counts.duplicate} que ya existen`}
                </label>
              )}

              <p className="text-xs text-slate-500">Esto <strong>suma</strong> movimientos: no borra ni cambia los que ya tenés. Si querés estar tranquilo, exportá antes un <Link to="/mas/backup" className="underline">backup</Link>.</p>
              <PrimaryButton type="button" disabled={saving || toImport === 0} onClick={() => void handleImport()}>
                {toImport === 0 ? 'No hay movimientos para importar' : `Importar ${toImport} ${plural(toImport, 'movimiento', 'movimientos')}`}
              </PrimaryButton>
            </section>
          )}
        </div>
      )}
    </>
  );
}

function PreviewList({ items, categoryName, newCategoryName, accountName, accounts }: {
  items: PlanItem[]; categoryName: Map<string, string>; newCategoryName: Map<string, string>; accountName: Map<string, string>; accounts: number;
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Primeros movimientos</h3>
      <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg bg-slate-800/50">
        {items.map((item) => {
          const d = item.draft!;
          const category = d.category ? ('id' in d.category ? categoryName.get(d.category.id) : `${newCategoryName.get(d.category.newKey) ?? ''} (nueva)`) : undefined;
          return (
            <li key={item.line} className="flex items-center gap-2 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate">{d.description || '(sin descripción)'}</span>
                <span className="block truncate text-xs text-slate-500">{formatDate(d.date)}{category ? ` · ${category}` : ''}{accounts > 1 ? ` · ${accountName.get(d.accountId) ?? ''}` : ''}</span>
              </span>
              <span className={`shrink-0 font-medium tabular-nums ${d.type === 'income' ? 'text-emerald-400' : ''}`}>
                {d.type === 'income' ? '+' : '-'}{formatMoney(d.amount)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
