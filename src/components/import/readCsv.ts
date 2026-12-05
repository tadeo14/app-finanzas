import { parseCSV } from '../../domain/csvParse';
import { looksLikeHeader } from '../../domain/importMovements';
import { MAX_IMPORT_ROWS } from '../../db/importRepo';

const MAX_FILE_BYTES = 5 * 1024 * 1024;

export type CsvLoad =
  | { ok: true; name: string; rows: string[][]; delimiter: string; header: boolean }
  | { ok: false; error: string };

/** Lee y revisa el archivo elegido: no es un Excel, no es enorme, no está vacío y no tiene demasiadas filas. */
export async function readCsvFile(file: File): Promise<CsvLoad> {
  if (/\.xlsx?$/i.test(file.name)) {
    return { ok: false, error: 'Los archivos de Excel (.xlsx) no se leen directo. Abrilo y guardalo como CSV (Archivo → Guardar como / Descargar → CSV) y elegí ese archivo.' };
  }
  if (file.size > MAX_FILE_BYTES) return { ok: false, error: 'El archivo es demasiado grande (máximo 5 MB).' };
  const { rows, delimiter } = parseCSV(await file.text());
  if (rows.length === 0) return { ok: false, error: 'El archivo está vacío.' };
  const header = looksLikeHeader(rows[0]!);
  if (rows.length - (header ? 1 : 0) > MAX_IMPORT_ROWS) {
    return { ok: false, error: `El archivo tiene demasiadas filas (máximo ${MAX_IMPORT_ROWS}). Dividilo en varios.` };
  }
  return { ok: true, name: file.name, rows, delimiter, header };
}
