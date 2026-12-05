import { Field, inputClass } from '../ui';

const DELIMITER_NAME: Record<string, string> = { ';': 'punto y coma', ',': 'coma', '\t': 'tabulación', '|': 'barra vertical' };

export interface MapperField<K extends string> {
  field: K;
  label: string;
  optional?: boolean;
  hint?: string;
}

/**
 * Paso "Columnas" de la importación: plegado con un resumen de lo detectado, y se abre solo si falta algo.
 * Sirve para cualquier conjunto de campos.
 */
export default function ColumnMapper<K extends string>({
  fileName, delimiter, rowCount, headers, fields, mapping, onChange, hasHeader, onHeaderChange, resolved, recap, open, onOpenChange,
}: {
  fileName: string;
  delimiter: string;
  rowCount: number;
  headers: string[];
  fields: MapperField<K>[];
  mapping: Record<K, number | null>;
  onChange: (mapping: Record<K, number | null>) => void;
  hasHeader: boolean;
  onHeaderChange: (value: boolean) => void;
  /** ¿Se detectó lo mínimo para importar? */
  resolved: boolean;
  recap: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <details open={open} onToggle={(e) => onOpenChange(e.currentTarget.open)} className="rounded-xl bg-slate-900 p-4">
      <summary className="cursor-pointer">
        <span className="font-medium">2. Columnas</span>
        <span className="mt-1 block text-xs font-normal text-slate-500">
          {fileName} · {rowCount} {rowCount === 1 ? 'fila' : 'filas'} · separado por {DELIMITER_NAME[delimiter] ?? 'comas'}
        </span>
        <span className={`mt-1 block text-xs font-normal ${resolved ? 'text-emerald-400' : 'text-amber-300'}`}>
          {resolved ? `✓ ${recap}` : 'Falta indicar la fecha y el monto'} · {open ? 'tocá para cerrar' : 'tocá para revisar'}
        </span>
      </summary>
      <div className="mt-4 space-y-4">
        <label className="flex items-center gap-3 text-sm text-slate-300">
          <input type="checkbox" className="h-5 w-5 accent-emerald-500" checked={hasHeader} onChange={(e) => onHeaderChange(e.target.checked)} />
          La primera fila son los títulos de las columnas
        </label>

        {fields.map(({ field, label, optional, hint }) => (
          <Field key={field} label={`${label}${optional ? '' : ' *'}`}>
            <select
              aria-label={label}
              className={inputClass}
              value={mapping[field] ?? ''}
              onChange={(e) => onChange({ ...mapping, [field]: e.target.value === '' ? null : Number(e.target.value) })}
            >
              <option value="">— No tiene —</option>
              {headers.map((h, i) => (
                <option key={i} value={i}>{i + 1}. {h || '(sin nombre)'}</option>
              ))}
            </select>
            {hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
          </Field>
        ))}
      </div>
    </details>
  );
}
