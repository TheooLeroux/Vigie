import { createHash } from "node:crypto";
import type { SiteInventory } from "../src/lib/types";

export function inventoryFingerprint(inventory: SiteInventory) {
  const rows = (items: SiteInventory["plugins"]) => items.map(item =>
    JSON.stringify([item.slug, item.file, item.version, item.active, item.mustUse, item.template])).sort();
  return createHash("sha256").update(JSON.stringify([
    inventory.wordpress?.version, inventory.php?.version, rows(inventory.plugins), rows(inventory.themes),
  ])).digest("hex");
}
