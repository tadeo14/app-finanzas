// Guarda un plan de importación (movimientos de cuenta o compras con tarjeta) y permite deshacerlo.
import { normalizeText, validateTransaction } from '../domain/accounts';
import type { CardImportPlan } from '../domain/importCardPurchases';
import type { CategoryRef, ImportPlan, PlanCategory } from '../domain/importMovements';
import type { Category, Transaction } from '../domain/types';
import { deletePurchase, savePurchase } from './cardsRepo';
import { deleteCategory } from './catalogRepo';
import { ValidationError } from './errors';
import type { FinanzasDB } from './schema';

/** Tope para no trabar el dispositivo con un archivo enorme. */
export const MAX_IMPORT_ROWS = 20_000;

export interface ImportResult {
  importId: string;
  imported: number;
  createdCategoryIds: string[];
}

/**
 * Arma (en memoria, para guardar dentro de la transacción) las categorías nuevas del plan resolviendo sus padres:
 * existentes o del mismo plan. `resolve` devuelve el id de una referencia, o undefined si esa categoría ya no existe.
 */
async function makeCategoryCreator(database: FinanzasDB, planned: readonly PlanCategory[]) {
  const existing = await database.categories.toArray();
  // ids de categorías que existen: las de la base y, a medida que se crean, las nuevas
  const known = new Set(existing.map((c) => c.id));
  const createdIds = new Map<string, string>();
  const byKey = new Map(planned.map((c) => [c.key, c]));
  const toCreate: Category[] = [];

  const idFor = (key: string): string => {
    const already = createdIds.get(key);
    if (already) return already;
    const entry = byKey.get(key);
    if (!entry) throw new ValidationError(['El plan de importación está incompleto. Volvé a cargar el archivo.']);
    const parentId = entry.parent ? ('id' in entry.parent ? entry.parent.id : idFor(entry.parent.newKey)) : undefined;
    const category: Category = { id: crypto.randomUUID(), name: entry.name, kind: entry.kind };
    // un padre borrado desde que se armó el plan: la categoría queda como principal
    if (parentId && known.has(parentId)) category.parentId = parentId;
    createdIds.set(key, category.id);
    known.add(category.id);
    toCreate.push(category);
    return category.id;
  };

  return {
    toCreate,
    /** Solo se crean las categorías que alguna fila elegida usa (las de duplicados salteados no). */
    ensure(ref: CategoryRef | undefined): void {
      if (ref && 'newKey' in ref) idFor(ref.newKey);
    },
    resolve(ref: CategoryRef | undefined): string | undefined {
      if (!ref) return undefined;
      const id = 'id' in ref ? ref.id : createdIds.get(ref.newKey);
      return id && known.has(id) ? id : undefined; // una categoría borrada desde que se armó el plan → sin categoría
    },
    /**
     * Categoría de gasto para las compras con tarjeta que no traen una (una compra con tarjeta siempre tiene categoría):
     * "Otros" si existe, si no la primera de gastos y, si no hay ninguna, una nueva "Sin categoría".
     */
    fallbackExpense(): string {
      const all = [...existing, ...toCreate].filter((c) => c.kind === 'expense' && known.has(c.id));
      const found = all.find((c) => !c.parentId && normalizeText(c.name) === 'otros') ?? all.find((c) => !c.parentId) ?? all[0];
      if (found) return found.id;
      const category: Category = { id: crypto.randomUUID(), name: 'Sin categoría', kind: 'expense' };
      known.add(category.id);
      toCreate.push(category);
      return category.id;
    },
  };
}

/**
 * Importa los movimientos "ok" del plan (y los duplicados, si se pide). Todo o nada: crea las categorías nuevas y
 * los movimientos en una sola transacción, y si algo no valida no queda nada a medias.
 */
export async function importMovements(
  database: FinanzasDB,
  plan: ImportPlan,
  options: { includeDuplicates?: boolean } = {},
): Promise<ImportResult> {
  const chosen = plan.items.filter((i) => i.draft && (i.status === 'ok' || (options.includeDuplicates && i.status === 'duplicate')));
  if (chosen.length === 0) throw new ValidationError(['No hay movimientos para importar.']);
  if (chosen.length > MAX_IMPORT_ROWS) throw new ValidationError([`El archivo tiene demasiados movimientos (máximo ${MAX_IMPORT_ROWS}).`]);

  return database.transaction('rw', database.accounts, database.categories, database.transactions, async () => {
    const accounts = await database.accounts.toArray();
    const categories = await makeCategoryCreator(database, plan.newCategories);
    for (const item of chosen) categories.ensure(item.draft?.category);

    const importId = crypto.randomUUID();
    const transactions: Transaction[] = chosen.map((item) => {
      const d = item.draft!;
      const tx: Transaction = {
        id: crypto.randomUUID(),
        type: d.type,
        accountId: d.accountId,
        amount: d.amount,
        date: d.date,
        description: d.description,
        importId,
      };
      const category = categories.resolve(d.category);
      if (category) tx.categoryId = category;
      const errors = validateTransaction(tx, accounts);
      if (errors.length) throw new ValidationError([`Línea ${item.line}: ${errors.join(' ')}`]);
      return tx;
    });

    await database.categories.bulkAdd(categories.toCreate);
    await database.transactions.bulkAdd(transactions);
    return { importId, imported: transactions.length, createdCategoryIds: categories.toCreate.map((c) => c.id) };
  });
}

/**
 * Importa las compras con tarjeta del plan. Cada compra pasa por `savePurchase`, así que sus cuotas se generan con las
 * mismas reglas que al cargarla a mano. Todo o nada, igual que los movimientos.
 */
export async function importCardPurchases(
  database: FinanzasDB,
  cardId: string,
  plan: CardImportPlan,
  options: { includeDuplicates?: boolean } = {},
): Promise<ImportResult> {
  const chosen = plan.items.filter((i) => i.draft && (i.status === 'ok' || (options.includeDuplicates && i.status === 'duplicate')));
  if (chosen.length === 0) throw new ValidationError(['No hay compras para importar.']);
  if (chosen.length > MAX_IMPORT_ROWS) throw new ValidationError([`El archivo tiene demasiadas compras (máximo ${MAX_IMPORT_ROWS}).`]);

  return database.transaction('rw', [database.categories, database.cards, database.statements, database.cardPurchases, database.installments], async () => {
    const categories = await makeCategoryCreator(database, plan.newCategories);
    for (const item of chosen) categories.ensure(item.draft?.category);
    let fallback: string | undefined;

    const importId = crypto.randomUUID();
    for (const item of chosen) {
      const d = item.draft!;
      const categoryId = categories.resolve(d.category) ?? (fallback ??= categories.fallbackExpense());
      try {
        await savePurchase(database, {
          cardId,
          date: d.date,
          description: d.description,
          categoryId,
          currency: d.currency,
          installments: d.installments,
          amountMode: d.amountMode,
          totalAmount: d.amountMode === 'total' ? d.amount : 0,
          installmentAmount: d.amountMode === 'perInstallment' ? d.amount : undefined,
          startInstallment: d.startInstallment,
          firstPeriodOverride: d.firstPeriodOverride,
          isRefund: d.isRefund,
          importId,
        });
      } catch (error) {
        if (error instanceof ValidationError) throw new ValidationError([`Línea ${item.line}: ${error.errors.join(' ')}`]);
        throw error;
      }
    }
    // la categoría de las compras no se valida al guardarlas: las nuevas se agregan al final, en la misma transacción
    await database.categories.bulkAdd(categories.toCreate);
    return { importId, imported: chosen.length, createdCategoryIds: categories.toCreate.map((c) => c.id) };
  });
}

/** Deshace una importación: borra sus movimientos y compras (con sus cuotas) y las categorías que creó si quedaron sin uso. */
export async function undoImport(database: FinanzasDB, importId: string, createdCategoryIds: readonly string[] = []): Promise<number> {
  let removed = await database.transactions.filter((t) => t.importId === importId).delete();
  const purchases = await database.cardPurchases.filter((p) => p.importId === importId).toArray();
  for (const purchase of purchases) await deletePurchase(database, purchase.id);
  removed += purchases.length;
  // primero las subcategorías, después sus padres
  for (const id of [...createdCategoryIds].reverse()) {
    try {
      await deleteCategory(database, id);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error; // la categoría ya se usa en otro lado: se conserva
    }
  }
  return removed;
}
