import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { STORES, storeName } from "@/lib/stores";
import { isDesktopGpuOffer } from "@/lib/offer-classifier";
import { hasValidMerchantUrl, isPlausiblePromo } from "@/lib/gpu-offers";
import { sendEmail, emailLayout, offerRow } from "./brevo.server";
import { parseListingDetailed, shouldReconcileMissingOffers } from "@/lib/parse-listing";
import { canReconcilePage, emptyStoreRun, encodeStoreRun, type StoreRun } from "@/lib/store-health";
import { shouldRecordPriceHistory } from "@/lib/price-history";

const FC = "https://api.firecrawl.dev/v2";

function assertDbSuccess(error: { message: string } | null, operation: string): void {
  if (error) throw new Error(`Supabase · ${operation}: ${error.message}`);
}

function fcHeaders() {
  const key = process.env['FIRECRAWL_API_KEY'];
  if (!key) throw new Error("Firecrawl n'est pas configuré");
  return { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
}

/** Start a Firecrawl batch scrape for every due GPU × store. Returns the batch id or null. */
export async function startRefresh({ force = false } = {}) {
  const db = supabaseAdmin;
  const { data: pending, error: pendingError } = await db
    .from("scrape_batches").select("id,started_at").eq("status", "pending")
    .gte("started_at", new Date(Date.now() - 20 * 60_000).toISOString());
  assertDbSuccess(pendingError, "lecture des lots en attente");
  if (pending && pending.length) return { started: false, reason: "Une actualisation est déjà en cours" };

  const { data: settings, error: settingsError } = await db.from("user_settings").select("stores");
  assertDbSuccess(settingsError, "lecture des préférences");
  const storeIds = new Set<string>((settings ?? []).flatMap((s) => s.stores));
  if (!storeIds.size) STORES.forEach((s) => storeIds.add(s.id));

  // Automatic refreshes run once per day; the cron route restricts their start to 06:00 in Paris.
  const cutoff = new Date(Date.now() - (force ? 0 : 24 * 3600_000)).toISOString();
  const { data: gpus, error: gpusError } = await db.from("gpus").select("*")
    .or(`last_refreshed_at.is.null,last_refreshed_at.lt.${cutoff}`);
  assertDbSuccess(gpusError, "lecture des cartes graphiques");
  if (!gpus?.length) return { started: false, reason: "Rien à actualiser pour le moment" };

  const jobs = gpus.flatMap((g) =>
    STORES.filter((s) => storeIds.has(s.id)).map((s) => ({ url: s.searchUrl(g.search_query), gpu_id: g.id, store: s.id })),
  );
  const { error: jobsError } = await db.from("scrape_jobs").upsert(jobs.map((j) => ({ ...j, started_at: new Date().toISOString() })));
  assertDbSuccess(jobsError, "enregistrement des tâches de scraping");

  const res = await fetch(`${FC}/batch/scrape`, {
    method: "POST",
    headers: fcHeaders(),
    body: JSON.stringify({
      urls: jobs.map((j) => j.url),
      formats: ["markdown"],
      onlyMainContent: true,
      location: { country: "FR", languages: ["fr-FR"] },
      ignoreInvalidURLs: true,
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Firecrawl [${res.status}]: ${body}`);
  const { id } = JSON.parse(body) as { id: string };
  const { error: batchError } = await db.from("scrape_batches").insert({ id, url_count: jobs.length });
  assertDbSuccess(batchError, "enregistrement du lot Firecrawl");
  const { error: refreshError } = await db.from("gpus").update({ last_refreshed_at: new Date().toISOString() }).in("id", gpus.map((g) => g.id));
  assertDbSuccess(refreshError, "mise à jour de la date d'actualisation");
  return { started: true, batchId: id, urls: jobs.length };
}

interface FcDoc { markdown?: string; metadata?: { sourceURL?: string; url?: string; statusCode?: number; error?: string } }

/** Poll pending batches and ingest finished ones. */
export async function syncBatches() {
  const db = supabaseAdmin;
  const { data: batches, error: batchesError } = await db.from("scrape_batches").select("*").eq("status", "pending").order("started_at");
  assertDbSuccess(batchesError, "lecture des lots à synchroniser");
  let ingested = 0;
  for (const b of batches ?? []) {
    let url: string | null = `${FC}/batch/scrape/${b.id}`;
    const docs: FcDoc[] = [];
    let status = "";
    while (url) {
      const res: Response = await fetch(url, { headers: fcHeaders() });
      const text = await res.text();
      if (!res.ok) {
        const { error: failedError } = await db.from("scrape_batches").update({ status: "failed", error: `[${res.status}] ${text.slice(0, 500)}` }).eq("id", b.id);
        assertDbSuccess(failedError, "enregistrement de l'échec Firecrawl");
        url = null; status = "failed"; break;
      }
      const j = JSON.parse(text) as { status: string; data?: FcDoc[]; next?: string | null };
      status = j.status;
      if (status !== "completed") { url = null; break; }
      docs.push(...(j.data ?? []));
      url = j.next ? j.next.replace("https://api.firecrawl.dev/v2", FC) : null;
    }
    if (status === "completed") {
      await ingestDocs(docs);
      const { error: doneError } = await db.from("scrape_batches").update({ status: "done", ingested_at: new Date().toISOString() }).eq("id", b.id);
      assertDbSuccess(doneError, "validation du lot après ingestion");
      ingested++;
    } else if (status !== "failed" && Date.now() - new Date(b.started_at).getTime() > 3 * 3600_000) {
      const { error: timeoutError } = await db.from("scrape_batches").update({ status: "failed", error: "Délai dépassé" }).eq("id", b.id);
      assertDbSuccess(timeoutError, "enregistrement du délai dépassé");
    }
  }
  return { ingested, pending: (batches?.length ?? 0) - ingested };
}

async function ingestDocs(docs: FcDoc[]) {
  const db = supabaseAdmin;
  const { data: jobs, error: jobsError } = await db.from("scrape_jobs").select("url,gpu_id,store");
  assertDbSuccess(jobsError, "lecture des tâches de scraping");
  const jobByUrl = new Map((jobs ?? []).map((j) => [j.url, j]));
  const { data: gpus, error: gpusError } = await db.from("gpus").select("id,name,brand,match_token");
  assertDbSuccess(gpusError, "lecture des cartes graphiques pour ingestion");
  const gpuById = new Map((gpus ?? []).map((g) => [g.id, g]));
  const now = new Date().toISOString();
  const { data: previousOffers, error: previousError } = await db.from("offers").select("store,title,url,gpu_id").eq("in_stock", true);
  assertDbSuccess(previousError, "lecture des offres pour diagnostic");
  const storeRuns = new Map<string, StoreRun>();
  const validLinks = new Map<string, Set<string>>();
  const previousCounts = new Map<string, number>();
  for (const offer of previousOffers ?? []) {
    const model = gpuById.get(offer.gpu_id);
    if (model && isDesktopGpuOffer(offer.title, model) && hasValidMerchantUrl(offer)) {
      previousCounts.set(offer.store, (previousCounts.get(offer.store) ?? 0) + 1);
    }
  }

  for (const doc of docs) {
    const src = doc.metadata?.sourceURL ?? doc.metadata?.url ?? "";
    const job = jobByUrl.get(src);
    if (!job) continue;
    const gpu = gpuById.get(job.gpu_id);
    const store = STORES.find((s) => s.id === job.store);
    if (!store) continue;
    const run = storeRuns.get(store.id) ?? emptyStoreRun(previousCounts.get(store.id) ?? 0);
    storeRuns.set(store.id, run);
    run.pages++;
    const code = doc.metadata?.statusCode ?? 200;
    if (code >= 400 || doc.metadata?.error) {
      run.httpErrors++;
      if ([403, 429, 503].includes(code)) run.unavailable++;
      continue;
    }
    run.httpSuccess++;
    if (!gpu) continue;

    const markdown = doc.markdown ?? "";
    if (/captcha|access denied|verify you are human|vérifiez que vous êtes humain/i.test(markdown)) {
      run.unavailable++;
      continue;
    }
    let listing: ReturnType<typeof parseListingDetailed>;
    try { listing = parseListingDetailed(markdown, store.origin); }
    catch { run.parseErrors++; continue; }
    const parsedProducts = listing.products;
    run.productsDetected += listing.diagnostics.productsDetected;
    run.missingTitle += listing.diagnostics.missingTitle;
    run.wrongDomain += listing.diagnostics.wrongDomain;
    run.missingPrice += listing.diagnostics.missingPrice;
    const matchingProducts = parsedProducts.filter((p) =>
      p.title && p.url && typeof p.price === "number" &&
      p.price >= 60 && p.price <= 6000 &&
      // Carte graphique de bureau du bon modèle uniquement : ni portable, ni PC complet, ni accessoire, ni modèle voisin.
      isDesktopGpuOffer(p.title, gpu),
    );
    run.offTopic += parsedProducts.length - matchingProducts.length;
    const links = validLinks.get(store.id) ?? new Set<string>();
    matchingProducts.forEach((product) => links.add(product.url));
    validLinks.set(store.id, links);
    run.validOffers = links.size;
    const seen: string[] = [];
    for (const p of matchingProducts) {
      let parsedLink: URL;
      try { parsedLink = new URL(p.url, store.origin); } catch { continue; }
      if (parsedLink.origin !== new URL(store.origin).origin) continue;
      const link = parsedLink.toString();
      const old = typeof p.old_price === "number" && p.old_price > p.price ? p.old_price : null;
      const inStock = p.in_stock !== false;
      seen.push(link);

      const { data: prev, error: previousOfferError } = await db.from("offers").select("id,price").eq("url", link).maybeSingle();
      assertDbSuccess(previousOfferError, "lecture de l'offre précédente");
      const { data: offer, error: offerError } = await db.from("offers").upsert({
        gpu_id: gpu.id, store: store.id, title: p.title.slice(0, 300), url: link,
        price: p.price, old_price: old, in_stock: inStock, last_checked_at: now,
      }, { onConflict: "url" }).select("id").single();
      assertDbSuccess(offerError, "enregistrement de l'offre");
      if (!offer) throw new Error("Supabase · enregistrement de l'offre : aucun identifiant retourné");
      const { data: latestHistory, error: latestHistoryError } = await db.from("price_history")
        .select("price,in_stock,recorded_at").eq("offer_id", offer.id)
        .order("recorded_at", { ascending: false }).limit(1).maybeSingle();
      assertDbSuccess(latestHistoryError, "lecture du dernier relevé de prix");
      if (shouldRecordPriceHistory(latestHistory, { price: p.price, in_stock: inStock }, new Date())) {
        const { error: historyError } = await db.from("price_history").insert({ offer_id: offer.id, gpu_id: gpu.id, price: p.price, in_stock: inStock });
        assertDbSuccess(historyError, "enregistrement de l'historique des prix");
      }
      if (inStock) await checkAlerts({ offerId: offer.id, gpuId: gpu.id, gpuName: gpu.name, title: p.title, store: store.id, url: link, price: p.price, prevPrice: prev ? Number(prev.price) : null });
    }

    // Fail closed: an empty or unrecognized search result is not proof of a stock outage.
    // Reconcile missing offers only after at least one valid matching GPU listing was parsed.
    if (shouldReconcileMissingOffers(seen, canReconcilePage(listing.diagnostics, matchingProducts.length, parsedProducts.length))) {
      let q = db.from("offers").update({ in_stock: false, last_checked_at: now }).eq("gpu_id", gpu.id).eq("store", store.id);
      q = q.not("url", "in", `(${seen.map((u) => `"${u.replace(/"/g, "")}"`).join(",")})`);
      const { error: reconcileError } = await q;
      assertDbSuccess(reconcileError, "mise à jour des disponibilités");
    }
  }

  for (const [store, run] of storeRuns) {
    const { error: storeStatusError } = await db.from("store_status").upsert({
      store, last_error: encodeStoreRun(run), last_attempt_at: now,
      ...(run.validOffers > 0 ? { last_success_at: now } : {}),
    });
    assertDbSuccess(storeStatusError, "mise à jour du statut de la boutique");
  }
}

async function userEmail(userId: string, fallback: string | null) {
  if (fallback) return fallback;
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
  if (error) throw new Error(`Supabase · récupération de l'e-mail utilisateur: ${error.message}`);
  return data.user?.email ?? null;
}

async function checkAlerts(o: { offerId: string; gpuId: string; gpuName: string; title: string; store: string; url: string; price: number; prevPrice: number | null }) {
  const db = supabaseAdmin;
  const { data: watchers, error: watchersError } = await db.from("watchlist").select("user_id,max_price").eq("gpu_id", o.gpuId);
  assertDbSuccess(watchersError, "lecture des abonnements aux alertes");
  if (!watchers?.length) return;
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  for (const w of watchers) {
    const { data: s, error: settingsError } = await db.from("user_settings").select("*").eq("user_id", w.user_id).maybeSingle();
    assertDbSuccess(settingsError, "lecture des paramètres d'alerte");
    if (s && !s.stores.includes(o.store)) continue;
    const threshold = s?.drop_threshold ?? 15;
    const kinds: { kind: string; note: string }[] = [];
    if (w.max_price != null && o.price <= Number(w.max_price)) kinds.push({ kind: "threshold", note: `sous votre seuil de ${Number(w.max_price).toFixed(0)} €` });
    if (o.prevPrice && ((o.prevPrice - o.price) / o.prevPrice) * 100 >= threshold)
      kinds.push({ kind: "drop", note: `baisse de ${Math.round(((o.prevPrice - o.price) / o.prevPrice) * 100)} % (avant ${o.prevPrice.toFixed(2)} €)` });
    for (const k of kinds) {
      const { data: already, error: alreadyError } = await db.from("alert_log").select("id").eq("user_id", w.user_id)
        .eq("offer_id", o.offerId).eq("kind", k.kind).gte("sent_at", since).limit(1);
      assertDbSuccess(alreadyError, "vérification des alertes déjà envoyées");
      if (already?.length) continue;
      const to = await userEmail(w.user_id, s?.email ?? null);
      if (!to) continue;
      try {
        // Reserve the 24-hour alert slot before sending, so a retry cannot send it twice.
        const { data: reservation, error: reservationError } = await db.from("alert_log")
          .insert({ user_id: w.user_id, offer_id: o.offerId, kind: k.kind, price: o.price })
          .select("id").single();
        assertDbSuccess(reservationError, "réservation de l'alerte");
        if (!reservation) throw new Error("Réservation d'alerte sans identifiant retourné");
        try {
          await sendEmail(to, `🔔 ${o.gpuName} à ${o.price.toFixed(2)} € chez ${storeName(o.store)}`,
            emailLayout(`Alerte prix : ${o.gpuName}`, offerRow({ title: o.title, store: storeName(o.store), price: o.price, url: o.url, note: k.note })));
        } catch (emailError) {
          const { error: rollbackError } = await db.from("alert_log").delete().eq("id", reservation.id);
          assertDbSuccess(rollbackError, "annulation de la réservation après échec e-mail");
          throw emailError;
        }
      } catch (e) { console.error("alert delivery failed", e); }
    }
  }
}

/** Build and send the daily report for one user. */
export async function sendDailyReport(userId: string) {
  const db = supabaseAdmin;
  const { data: s, error: settingsError } = await db.from("user_settings").select("*").eq("user_id", userId).maybeSingle();
  assertDbSuccess(settingsError, "lecture des préférences du rapport quotidien");
  const to = await userEmail(userId, s?.email ?? null);
  if (!to) return false;
  const brands = s?.brands ?? ["NVIDIA", "AMD", "Intel"];
  const stores = s?.stores ?? STORES.map((x) => x.id);
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();

  const { data: offers, error: offersError } = await db.from("offers").select("*, gpus!inner(name,brand,match_token)").in("store", stores).in("gpus.brand", brands);
  assertDbSuccess(offersError, "lecture des offres du rapport quotidien");
  const all = (offers ?? [])
    .map((o) => ({ ...o, price: Number(o.price), old_price: o.old_price ? Number(o.old_price) : null }))
    // Les anciennes annonces hors catégorie (portables, PC…) déjà en base ne doivent pas figurer dans le rapport.
    .filter((o) => isDesktopGpuOffer(o.title, o.gpus) && hasValidMerchantUrl(o));
  const inStock = all.filter((o) => o.in_stock && (!s?.budget_max || o.price <= Number(s.budget_max)));

  const bestByGpu = new Map<string, (typeof all)[number]>();
  for (const o of inStock) { const b = bestByGpu.get(o.gpu_id); if (!b || o.price < b.price) bestByGpu.set(o.gpu_id, o); }
  const best = [...bestByGpu.values()].sort((a, b) => a.price - b.price).slice(0, 8);
  const promos = inStock.filter((o) => isPlausiblePromo(o.price, o.old_price) && (o.old_price! - o.price) / o.old_price! >= 0.1)
    .sort((a, b) => (b.old_price! - b.price) / b.old_price! - (a.old_price! - a.price) / a.old_price!).slice(0, 6);
  const fresh = inStock.filter((o) => o.first_seen_at >= since).slice(0, 6);

  const { data: hist, error: historyError } = await db.from("price_history").select("offer_id,price,recorded_at").gte("recorded_at", new Date(Date.now() - 48 * 3600_000).toISOString()).order("recorded_at");
  assertDbSuccess(historyError, "lecture de l'historique du rapport quotidien");
  const firstPrice = new Map<string, number>();
  for (const h of hist ?? []) if (!firstPrice.has(h.offer_id)) firstPrice.set(h.offer_id, Number(h.price));
  const drops = inStock.filter((o) => (firstPrice.get(o.id) ?? 0) > o.price).slice(0, 6);

  const { data: watch, error: watchError } = await db.from("watchlist").select("gpu_id").eq("user_id", userId);
  assertDbSuccess(watchError, "lecture de la liste de suivi du rapport quotidien");
  const watched = new Set((watch ?? []).map((w) => w.gpu_id));
  const oos = all.filter((o) => !o.in_stock && watched.has(o.gpu_id)).slice(0, 6);

  const section = (t: string, items: string[]) => `<h2 style="font-size:16px;margin:22px 0 10px">${t}</h2>${items.length ? items.join("") : '<p style="color:#8a8f99;font-size:13px">Rien à signaler.</p>'}`;
  const row = (o: (typeof all)[number], note?: string) => offerRow({ title: o.title, store: storeName(o.store), price: o.price, old_price: o.old_price, url: o.url, note });

  const html = emailLayout("Votre rapport du jour", [
    section("Meilleures offres du jour", best.map((o) => row(o, o.gpus.name))),
    section("Baisses de prix", drops.map((o) => row(o, `avant ${firstPrice.get(o.id)!.toFixed(2)} €`))),
    section("Nouvelles cartes détectées", fresh.map((o) => row(o))),
    section("Promotions intéressantes", promos.map((o) => row(o))),
    section("Indisponibles / en rupture (vos cartes suivies)", oos.map((o) => row(o, "rupture"))),
  ].join(""));
  if (!all.length) return false;
  await sendEmail(to, `GPU Price Tracker · rapport du ${new Date().toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" })}`, html);
  return true;
}
