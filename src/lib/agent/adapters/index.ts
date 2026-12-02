import {
  ensureDefaultAdaptersRegistered,
  registerSectionAdapter,
  setDefaultAdaptersLoader,
} from "../registry";
import { salesAdapter } from "./sales-adapter";
import { cashflowAdapter } from "./cashflow-adapter";
import { inventoryAdapter } from "./inventory-adapter";

let loaderWired = false;

/**
 * Wires the built-in Sales, CashFlow, and Inventory adapters into the central
 * registry via setDefaultAdaptersLoader() without modifying registry.ts.
 */
export function wireDefaultAdapters(): void {
  if (!loaderWired) {
    setDefaultAdaptersLoader(() => {
      registerSectionAdapter(salesAdapter);
      registerSectionAdapter(cashflowAdapter);
      registerSectionAdapter(inventoryAdapter);
    });
    loaderWired = true;
  }
  ensureDefaultAdaptersRegistered();
}

// Auto-wire on import so getRegisteredAdapters() / getAllAgentTools() stay populated.
wireDefaultAdapters();

export { salesAdapter, cashflowAdapter, inventoryAdapter };
