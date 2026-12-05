import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { SecondaryButton } from '../ui';

export const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Paso 1: elegir el archivo, con la ayuda para Excel y la plantilla de ejemplo. */
export function FileStep({ disabled, onFile, help, onTemplate }: {
  disabled: boolean;
  onFile: (file: File | undefined) => void;
  help: ReactNode;
  onTemplate: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="space-y-3 rounded-xl bg-slate-900 p-4">
      <h2 className="font-medium">1. Elegí el archivo</h2>
      <input
        ref={input}
        type="file"
        accept=".csv,.txt,text/csv,text/plain"
        aria-label="Elegir archivo CSV"
        disabled={disabled}
        onChange={(e) => {
          onFile(e.target.files?.[0]);
          // permite volver a elegir el mismo archivo
          if (input.current) input.current.value = '';
        }}
        className="block w-full text-sm text-slate-300 file:mr-3 file:rounded-xl file:border-0 file:bg-slate-800 file:px-4 file:py-3 file:text-sm file:font-medium file:text-slate-100"
      />
      <p className="text-xs text-slate-500">{help}</p>
      <button type="button" onClick={onTemplate} className="text-sm text-emerald-400">Descargar una plantilla de ejemplo</button>
    </section>
  );
}

/** Contador de la vista previa. */
export function Stat({ children, label, hint, alert = false }: { children: ReactNode; label: string; hint: string; alert?: boolean }) {
  return (
    <li className="rounded-lg bg-slate-800 p-2">
      <strong className={`tabular-nums ${alert ? 'text-red-400' : ''}`}>{children}</strong> {label}
      <span className="block text-xs text-slate-500">{hint}</span>
    </li>
  );
}

/** Filas que no se importan, con su línea y el motivo. */
export function ProblemList({ items }: { items: { line: number; status: string; reason?: string }[] }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return null;
  const shown = all ? items : items.slice(0, 8);
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Filas que no se importan ({items.length})</h3>
      <ul className="divide-y divide-slate-800 overflow-hidden rounded-lg bg-slate-800/50 text-sm">
        {shown.map((item) => (
          <li key={item.line} className="flex gap-3 px-3 py-2">
            <span className="shrink-0 text-xs tabular-nums text-slate-500">Línea {item.line}</span>
            <span className={item.status === 'error' ? 'text-red-300' : 'text-slate-400'}>
              <span aria-hidden>{item.status === 'error' ? '⚠ ' : '↷ '}</span>{item.reason}
            </span>
          </li>
        ))}
      </ul>
      {items.length > 8 && (
        <button type="button" onClick={() => setAll(!all)} className="mt-1 text-xs text-emerald-400">{all ? 'Ver menos' : `Ver las ${items.length}`}</button>
      )}
    </div>
  );
}

/** Resultado de una importación, con el acceso directo y el botón de deshacer. */
export function ResultPanel({ imported, undone, noun, nouns, createdCategories, link, linkLabel, onUndo, onAgain }: {
  imported: number;
  undone?: number;
  noun: string;
  nouns: string;
  createdCategories: number;
  link: string;
  linkLabel: string;
  onUndo: () => void;
  onAgain: () => void;
}) {
  return (
    <section className="space-y-3 rounded-xl bg-slate-900 p-4">
      {undone === undefined ? (
        <>
          <h2 className="text-lg font-semibold">Listo: se importaron {imported} {plural(imported, noun, nouns)}</h2>
          {createdCategories > 0 && <p className="text-sm text-slate-400">Se {plural(createdCategories, 'creó 1 categoría', `crearon ${createdCategories} categorías`)}.</p>}
          <p className="text-sm text-slate-400">Si algo no salió como esperabas, podés deshacer la importación ahora.</p>
          <Link to={link} className="block rounded-xl bg-brand py-3.5 text-center text-base font-semibold text-white">{linkLabel}</Link>
          <SecondaryButton type="button" onClick={onUndo} className="border-red-900 text-red-300">Deshacer importación</SecondaryButton>
        </>
      ) : (
        <>
          <h2 className="text-lg font-semibold">Importación deshecha</h2>
          <p className="text-sm text-slate-400">Se borraron {undone} {plural(undone, noun, nouns)}.</p>
        </>
      )}
      <SecondaryButton type="button" onClick={onAgain}>Importar otro archivo</SecondaryButton>
    </section>
  );
}
