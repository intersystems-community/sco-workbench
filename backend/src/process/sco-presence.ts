/**
 * Does SCO still have the processes the Workbench deployed?
 *
 * A deploy is recorded in the Workbench database, but SCO can lose it afterwards
 * without the Workbench knowing: an SCO instance restarted from its image, a
 * namespace restored from a backup, a production edited by hand. The list and the
 * editor would then keep saying "Deployed" for a process no issue can reach. This
 * reads what SCO has — the production's items and the process classes — so those
 * show "missing" instead; the deploy plan already treats that case as a repair.
 */
import type { IrisServices } from '../iris/index.js';
import { getProductionStatus, listConfigItems } from '../iris/production-ops.js';

export interface ScoPresencePort {
  /** The names of the active production's items; null when SCO has no production to look in. */
  productionItems(): Promise<string[] | null>;
  /** Which of these classes SCO has. */
  existingClasses(names: readonly string[]): Promise<Set<string>>;
}

/** A deployed process as SCO should have it: its production item and its class. */
export interface PresenceTarget {
  id: string;
  itemName: string;
  className: string;
}

export function irisPresence(iris: IrisServices): ScoPresencePort {
  return {
    async productionItems() {
      return iris.native.withFreshConnection((n) => {
        const s = getProductionStatus(n);
        if (!s.productionName) return null;
        const items = listConfigItems(n, s.productionName);
        // listConfigItems answers [] when the production cannot be opened, and a real
        // one always has items (the issue queue and router): [] is "cannot tell".
        return items.length ? items.map((i) => i.name) : null;
      });
    },
    async existingClasses(names) {
      if (!names.length) return new Set();
      const rows = await iris.atelier.query<{ ID: string }>(
        'SELECT ID FROM %Dictionary.ClassDefinition WHERE ID %INLIST $LISTFROMSTRING(?)',
        [names.join(',')],
      );
      return new Set(rows.map((r) => String(r.ID)));
    },
  };
}

/**
 * For each target: true when SCO has both its item and its class, false when one is
 * gone. Null when SCO cannot say (no production, or it cannot be read).
 */
export async function readPresence(port: ScoPresencePort, targets: readonly PresenceTarget[]): Promise<Map<string, boolean> | null> {
  if (!targets.length) return new Map();
  const items = await port.productionItems();
  if (!items) return null;
  const inProduction = new Set(items);
  const classes = await port.existingClasses([...new Set(targets.map((t) => t.className))]);
  return new Map(targets.map((t) => [t.id, inProduction.has(t.itemName) && classes.has(t.className)]));
}
