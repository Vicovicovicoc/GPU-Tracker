export type StoreHealth = "operational" | "no_results" | "unusable_results" | "http_error" | "parse_error" | "unavailable";

export interface StoreRun {
  pages: number;
  httpErrors: number;
  unavailable: number;
  parseErrors: number;
  httpSuccess: number;
  productsDetected: number;
  validOffers: number;
  previousOffers: number;
  missingTitle: number;
  wrongDomain: number;
  missingPrice: number;
  offTopic: number;
}

export function emptyStoreRun(previousOffers = 0): StoreRun {
  return { pages: 0, httpErrors: 0, unavailable: 0, parseErrors: 0, httpSuccess: 0, productsDetected: 0,
    validOffers: 0, previousOffers, missingTitle: 0, wrongDomain: 0, missingPrice: 0, offTopic: 0 };
}

export const healthLabels: Record<StoreHealth, string> = {
  operational: "Opérationnel", no_results: "Aucun résultat", unusable_results: "Résultats non exploitables",
  http_error: "Erreur HTTP", parse_error: "Erreur de parsing", unavailable: "Boutique temporairement indisponible",
};

export function isSuddenDrop(previous: number, current: number): boolean { return previous >= 5 && current === 0; }

export function diagnoseStore(run: StoreRun): StoreHealth {
  if (run.validOffers > 0) return "operational";
  if (run.unavailable) return "unavailable";
  if (run.httpErrors) return "http_error";
  if (run.parseErrors) return "parse_error";
  if (run.productsDetected || run.missingTitle || run.wrongDomain || isSuddenDrop(run.previousOffers, run.validOffers)) return "unusable_results";
  return "no_results";
}

// Versioned diagnostics reuse the existing status field; no schema or historical rows are changed.
export function encodeStoreRun(run: StoreRun): string { return `gpu-health:v1:${JSON.stringify(run)}`; }

export function decodeStoreRun(value: string | null | undefined): StoreRun | null {
  if (!value?.startsWith("gpu-health:v1:")) return null;
  try {
    const parsed: unknown = JSON.parse(value.slice("gpu-health:v1:".length));
    if (!parsed || typeof parsed !== "object") return null;
    const template = emptyStoreRun();
    for (const key of Object.keys(template)) {
      const item = (parsed as Record<string, unknown>)[key];
      if (typeof item !== "number" || !Number.isFinite(item) || item < 0) return null;
    }
    return parsed as StoreRun;
  } catch { return null; }
}

export function canReconcilePage(diagnostics: { missingTitle: number; wrongDomain: number; missingPrice: number }, matching: number, parsed: number): boolean {
  return matching > 0 && matching === parsed && diagnostics.missingTitle === 0 && diagnostics.wrongDomain === 0 && diagnostics.missingPrice === 0;
}