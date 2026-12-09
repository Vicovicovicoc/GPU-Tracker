import { describe, expect, it } from "vitest";
import { canReconcilePage, decodeStoreRun, diagnoseStore, emptyStoreRun, encodeStoreRun, isSuddenDrop } from "@/lib/store-health";
import { parseListingDetailed, parseListing } from "@/lib/parse-listing";
import { STORES } from "@/lib/stores";

describe("store diagnosis", () => {
  it("does not treat HTTP 200 as useful scraping", () => {
    expect(diagnoseStore({ ...emptyStoreRun(), pages: 1, httpSuccess: 1 })).toBe("no_results");
  });
  it("distinguishes detected products from valid offers", () => {
    expect(diagnoseStore({ ...emptyStoreRun(), productsDetected: 75, offTopic: 75 })).toBe("unusable_results");
    expect(diagnoseStore({ ...emptyStoreRun(), productsDetected: 155, validOffers: 152 })).toBe("operational");
  });
  it("distinguishes HTTP, parsing and temporary failures", () => {
    expect(diagnoseStore({ ...emptyStoreRun(), httpErrors: 1 })).toBe("http_error");
    expect(diagnoseStore({ ...emptyStoreRun(), parseErrors: 1 })).toBe("parse_error");
    expect(diagnoseStore({ ...emptyStoreRun(), unavailable: 1 })).toBe("unavailable");
  });
  it("detects a drop to zero and preserves the diagnostic", () => {
    const run = emptyStoreRun(152);
    expect(isSuddenDrop(152, 0)).toBe(true);
    expect(diagnoseStore(run)).toBe("unusable_results");
    expect(decodeStoreRun(encodeStoreRun(run))).toEqual(run);
    expect(decodeStoreRun('gpu-health:v1:{"validOffers":0}')).toBeNull();
  });
  it("refuses missing-stock reconciliation on incomplete or empty pages", () => {
    expect(canReconcilePage({ missingTitle: 0, wrongDomain: 0, missingPrice: 0 }, 0, 0)).toBe(false);
    expect(canReconcilePage({ missingTitle: 1, wrongDomain: 0, missingPrice: 0 }, 1, 1)).toBe(false);
    expect(canReconcilePage({ missingTitle: 0, wrongDomain: 1, missingPrice: 0 }, 1, 1)).toBe(false);
    expect(canReconcilePage({ missingTitle: 0, wrongDomain: 0, missingPrice: 1 }, 1, 1)).toBe(false);
    expect(canReconcilePage({ missingTitle: 0, wrongDomain: 0, missingPrice: 0 }, 1, 1)).toBe(true);
  });
});

describe("merchant parsing regressions", () => {
  it("recovers the observed Amazon slug, never the query", () => {
    const result = parseListing('[549,90 €](https://www.amazon.fr/MSI-GeForce-RTX-4070-Ventus/dp/B123456789)', "https://www.amazon.fr");
    expect(result[0]).toMatchObject({ title: "MSI GeForce RTX 4070 Ventus", price: 549.9 });
    expect(parseListing('[549,90 €](https://www.amazon.fr/dp/B123456789)', "https://www.amazon.fr")).toEqual([]);
  });
  it("uses an adjacent Amazon product heading when the link has no slug", () => {
    const result = parseListing('### MSI GeForce RTX 4070 Ventus\n[549,90 €](https://www.amazon.fr/dp/B123456789)', "https://www.amazon.fr");
    expect(result[0]?.title).toBe("MSI GeForce RTX 4070 Ventus");
  });
  it("associates Cdiscount prices across auxiliary links beyond 800 characters", () => {
    const md = '[MSI GeForce RTX 4070 Ventus](/informatique/cartes-graphiques/msi/f-10767-abc.html)\n[Livraison gratuite](/livraison)\n' + "Description ".repeat(100) + '\n549,90 €\n[Gigabyte GeForce RTX 5070 Gaming](/informatique/cartes-graphiques/gigabyte/f-10767-def.html)\n699,90 €';
    expect(parseListing(md, "https://www.cdiscount.com").map((p) => p.price)).toEqual([549.9, 699.9]);
  });
  it("rejects navigation and diagnoses absent prices and incorrect hosts", () => {
    const result = parseListingDetailed('[Voir toutes les RTX 4070](/category)\n599 €\n[MSI GeForce RTX 4070 Ventus](/product)\n[Gigabyte GeForce RTX 5070](https://www.ldlc.com.evil.example/product)', "https://www.ldlc.com");
    expect(result.products).toEqual([]);
    expect(result.diagnostics).toMatchObject({ missingPrice: 1, wrongDomain: 1 });
  });
  it("uses the new search formats without changing the other five merchants", () => {
    expect(STORES.find((s) => s.id === "topachat")?.searchUrl("RTX 5070")).toBe("https://www.topachat.com/search/RTX%205070");
    expect(STORES.find((s) => s.id === "rueducommerce")?.searchUrl("RTX 4070")).toBe("https://www.rueducommerce.fr/recherche/rtx-4070/");
    expect(STORES.find((s) => s.id === "materielnet")?.searchUrl("RTX 4070")).toBe("https://www.materiel.net/recherche/RTX%204070/");
  });
});