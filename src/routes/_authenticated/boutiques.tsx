import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { gpusQuery, offersQuery, storeStatusQuery } from "@/lib/queries";
import { STORES } from "@/lib/stores";
import { validOffers } from "@/lib/gpu-offers";
import { decodeStoreRun, diagnoseStore, healthLabels, isSuddenDrop } from "@/lib/store-health";

export const Route = createFileRoute("/_authenticated/boutiques")({
  head: () => ({ meta: [
    { title: "Boutiques — GPU Price Tracker" },
    { name: "description", content: "État des relevés de prix et offres fiables des sept boutiques suivies." },
    { property: "og:title", content: "Boutiques — GPU Price Tracker" },
    { property: "og:description", content: "Disponibilité et qualité des résultats par marchand." },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary" },
  ] }),
  component: Boutiques,
});

const fmt = (date: string | null) => date
  ? new Date(date).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" })
  : "Jamais";

function Boutiques() {
  const { data: status = [], isLoading: loadingStatus } = useQuery(storeStatusQuery);
  const { data: offers = [], isLoading: loadingOffers } = useQuery(offersQuery);
  const { data: gpus = [], isLoading: loadingGpus } = useQuery(gpusQuery);
  const reliable = validOffers(offers, gpus);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Boutiques partenaires</h1>
        <p className="mt-1 text-sm text-muted-foreground">État des relevés et accès directs aux marchands suivis.</p>
      </div>
      {loadingStatus || loadingOffers || loadingGpus ? <p className="text-sm text-muted-foreground">Chargement des boutiques…</p> : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {STORES.map((store) => {
            const state = status.find((item) => item.store === store.id);
            const count = reliable.filter((offer) => offer.store === store.id && offer.in_stock).length;
            const run = decodeStoreRun(state?.last_error);
            const health = run ? diagnoseStore(run) : null;
            return (
              <article key={store.id} className="rounded-xl border bg-card-gradient p-4">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="font-semibold">{store.name}</h2>
                  <Badge className="max-w-[55%] whitespace-normal text-right" variant={health && health !== "operational" ? "destructive" : "outline"}>
                    {health ? healthLabels[health] : state?.last_error ? "Erreur de relevé" : "À vérifier"}
                  </Badge>
                </div>
                <div className="mt-4 font-mono text-2xl font-semibold">{count}</div>
                <div className="text-xs text-muted-foreground">offres actuellement en stock</div>
                <div className="mt-3 text-xs text-muted-foreground">
                  <p>Dernier relevé : {run ? `${run.productsDetected} produits détectés · ${run.validOffers} offres valides` : "comptes non disponibles"}</p>
                  {run && <p>HTTP réussis : {run.httpSuccess}/{run.pages} · erreurs : {run.httpErrors + run.parseErrors}</p>}
                  {run && Boolean(run.missingTitle + run.wrongDomain + run.missingPrice + run.offTopic) && <p>Rejets : {run.missingTitle} sans titre · {run.wrongDomain} mauvais domaine · {run.missingPrice} sans prix · {run.offTopic} hors sujet</p>}
                  {run && isSuddenDrop(run.previousOffers, run.validOffers) && <p className="text-destructive">Chute à zéro : anciennes offres conservées.</p>}
                </div>
                <div className="mt-3 space-y-1 text-xs text-muted-foreground">
                  <p>Dernière tentative : {fmt(state?.last_attempt_at ?? null)}</p>
                  <p>Dernière réussite : {fmt(state?.last_success_at ?? null)}</p>
                </div>
                {state?.last_error && !run && <p className="mt-2 rounded-md bg-destructive/10 p-2 text-xs text-destructive">{state.last_error}</p>}
                <a href={store.origin} target="_blank" rel="noopener noreferrer" className="mt-4 inline-flex items-center gap-1 text-sm text-primary hover:underline">
                  Visiter le site <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
