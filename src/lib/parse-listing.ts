export interface ParsedProduct {
  title: string;
  price: number;
  old_price: number | null;
  in_stock: boolean;
  url: string;
}

const GPU_TITLE = /\b(?:geforce|rtx|gtx|radeon|rx|arc)\b[\s\S]{0,35}\d{3,4}/i;
const PRICE_RE = /(\d{1,2}[\s\u00a0\u202f.]?\d{3}|\d{2,4})(?:[,.](\d{2})|\s?€\s?(\d{2}))?\s?€?/g;

/** Euro amounts only; model numbers and monthly instalments are not prices. */
export function extractPrices(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes("€") || /(?:\/\s*mois|par mois|mensualit)/i.test(line)) continue;
    for (const m of line.matchAll(PRICE_RE)) {
      if ((!m[0].includes("€") && !m[2]) || !m[1]) continue;
      const value = Number(m[1].replace(/[\s\u00a0\u202f.]/g, "")) + Number(m[2] ?? m[3] ?? 0) / 100;
      if (value >= 60 && value <= 6000) out.push(value);
    }
  }
  return out;
}

export function isPriceOnlyTitle(title: string): boolean {
  return /€/.test(title) && /^[\d\s.,€~*]+$/.test(title.trim());
}

export function isNavigationTitle(title: string): boolean {
  return /^(?:voir|découvrir|rechercher|recherche|comparer|filtrer|trier|suivant|précédent|tous les|nos |accueil|panier|connexion|livraison)/i.test(title);
}

/** A slug may supply an observed name, never a model inferred from the search query. */
export function titleFromSlug(url: URL): string | null {
  try {
    const segment = url.pathname.split("/").find((part) => GPU_TITLE.test(part.replace(/[-_+]/g, " ")));
    if (!segment) return null;
    const title = decodeURIComponent(segment).replace(/\.html?$/i, "").replace(/[-_+]/g, " ").trim();
    return GPU_TITLE.test(title) ? title : null;
  } catch { return null; }
}

export interface ListingDiagnostics {
  productsDetected: number;
  missingTitle: number;
  wrongDomain: number;
  missingPrice: number;
}

export function parseListingDetailed(md: string, origin: string): { products: ParsedProduct[]; diagnostics: ListingDiagnostics } {
  const diagnostics: ListingDiagnostics = { productsDetected: 0, missingTitle: 0, wrongDomain: 0, missingPrice: 0 };
  const products: ParsedProduct[] = [];
  let expected: URL;
  try { expected = new URL(origin); } catch { return { products, diagnostics }; }
  const links = [...md.matchAll(/(?<!!)\[([^\]\n]{1,300})\]\(([^)\s]+)/g)];
  const candidates: { title: string; url: string; index: number; label: string }[] = [];
  for (const m of links) {
    const label = (m[1] ?? "").replace(/[*_#!]/g, "").trim();
    if (isNavigationTitle(label)) continue;
    let url: URL;
    try { url = new URL(m[2] ?? "", origin); } catch { continue; }
    // Search/category/navigation URLs never identify an individual product.
    if (/\/(?:search|recherche|r)\/|\/s$|\/c\d+\//i.test(url.pathname)) continue;
    let title = GPU_TITLE.test(label) && !isPriceOnlyTitle(label) ? label : null;
    if (!title && isPriceOnlyTitle(label)) title = titleFromSlug(url);
    if (!title && isPriceOnlyTitle(label)) {
      // Adjacent heading only, bounded by the preceding link: do not borrow another product's name.
      const previous = links.filter((l) => (l.index ?? 0) < (m.index ?? 0)).at(-1);
      const adjacent = md.slice(previous ? (previous.index ?? 0) + previous[0].length : Math.max(0, (m.index ?? 0) - 400), m.index);
      title = adjacent.split("\n").map((s) => s.replace(/^#+\s*/, "").trim()).reverse().find((s) => GPU_TITLE.test(s) && !s.includes("€") && s.length <= 300) ?? null;
    }
    if (!title) { if (isPriceOnlyTitle(label)) diagnostics.missingTitle++; continue; }
    if (url.protocol !== "https:" || url.hostname !== expected.hostname) { diagnostics.wrongDomain++; continue; }
    candidates.push({ title, url: url.toString(), index: m.index ?? 0, label });
  }
  const seen = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (!candidate || seen.has(candidate.url)) continue;
    seen.add(candidate.url);
    diagnostics.productsDetected++;
    // Ignore auxiliary links, but stop at the next distinct GPU product, not an arbitrary 800-character limit.
    const next = candidates.slice(i + 1).find((c) => c.url !== candidate.url);
    const block = md.slice(candidate.index, Math.min(next?.index ?? md.length, candidate.index + 6000));
    const text = block.replace(/\]\([^)]*\)/g, "]");
    const prices = extractPrices(text);
    if (!prices.length) { diagnostics.missingPrice++; continue; }
    const price = prices[0];
    if (price === undefined) continue;
    products.push({ title: candidate.title, url: candidate.url, price,
      old_price: prices.slice(1).find((p) => p > price && p < price * 2) ?? null,
      in_stock: !/rupture|indisponible|épuisé/i.test(text) });
  }
  return { products, diagnostics };
}

/** Empty/unrecognized searches cannot establish a stock outage. */
export function shouldReconcileMissingOffers(matchingProducts: readonly unknown[], complete = true): boolean {
  return complete && matchingProducts.length > 0;
}

export function parseListing(md: string, origin: string): ParsedProduct[] {
  return parseListingDetailed(md, origin).products;
}