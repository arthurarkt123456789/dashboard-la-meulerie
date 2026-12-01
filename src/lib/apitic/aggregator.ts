import "server-only";
import {
  getOrFetchRefs,
  getOrFetchSales,
  listCachedDates,
  readSalesCacheBatch,
  writeSalesCache,
} from "./cache";
import { UE_VAT_RATE, getUberEatsForStore } from "../uber-eats";
import {
  fetchAccounts,
  fetchCategories,
  fetchPaymentMeans,
  fetchProducts,
  fetchSalesForDate,
} from "./endpoints";
import {
  buildSegmentMapper,
  getConfiguredStoreLinks,
  getOpenedOverride,
} from "./mapping";
import type {
  FormuleKind,
  FormuleStats,
  PaymentMethod,
  PaymentSplit,
  Product as InternalProduct,
  Segment,
  Store,
  StoreData,
  StoreDaily,
  StoreHourly,
} from "./types";
import type {
  ApiticCategory,
  ApiticPaymentMean,
  ApiticProduct,
  ApiticSale,
} from "./raw-types";

// ────────────────────────────────────────────────────────────────────────
// Date helpers (Europe/Paris)
// ────────────────────────────────────────────────────────────────────────

function todayInParis(): string {
  return parisDate(new Date());
}

function parisDate(d: Date): string {
  const parts = new Intl.DateTimeFormat("fr-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  return `${parts.find((p) => p.type === "year")?.value}-${parts.find((p) => p.type === "month")?.value}-${parts.find((p) => p.type === "day")?.value}`;
}

function parisHour(iso: string): number {
  // APITIC datetimes look like "2026-05-19 13:42:11". Treat as Paris-local.
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2})/);
  if (!m) return -1;
  return Number(m[4]);
}

function parisDateFromDateTime(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[0] : "";
}

function listDates(fromDate: string, toDate: string): string[] {
  const out: string[] = [];
  const cur = new Date(`${fromDate}T00:00:00Z`);
  const end = new Date(`${toDate}T00:00:00Z`);
  while (cur.getTime() <= end.getTime()) {
    out.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return out;
}

function subtractDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// ────────────────────────────────────────────────────────────────────────
// Sales → per-day rollup
// ────────────────────────────────────────────────────────────────────────

// 3 years by default. Hard floor of 730 so the fiscal-year chart always gets
// 2 full Oct–Sept cycles regardless of the Railway env var value.
const HISTORY_DAYS = Math.max(730, Number(process.env.APITIC_HISTORY_DAYS || "1095"));

// Les exercices vont du 1er octobre au 30 septembre. La fenêtre démarre au
// plus tard le 1er octobre de l'exercice N-2, pour que l'exercice en cours et
// les deux précédents soient toujours complets, quel que soit HISTORY_DAYS.
function fiscalWindowStart(lastDay: string): string {
  const [y, m] = lastDay.split("-").map(Number);
  const currentFyStartYear = m >= 10 ? y : y - 1;
  return `${currentFyStartYear - 2}-10-01`;
}

// Nombre max de jours anciens manquants récupérés par requête en lecture :
// la fenêtre se complète d'elle-même sans marteler APITIC.
const BACKFILL_PER_REQUEST = Number(process.env.APITIC_BACKFILL_PER_REQUEST || "120");

type ProductLookup = Map<number, { name: string; categoryId: number; price: number }>;
type CategoryLookup = Map<number, { name: string }>;
type PaymentLookup = Map<number, { name: string }>;

function rollupDay(
  sales: ApiticSale[],
  fiscalDate: string,
  productLookup: ProductLookup,
  segmentOf: (categoryId: number) => Segment,
  fallbackSegment: Segment = "Snacking",
): StoreDaily {
  let ca = 0;
  let caHT = 0;
  let fromagerieCA = 0;
  let fromagerieCAHT = 0;
  let snackingCA = 0;
  let snackingCAHT = 0;
  let epicerieCA = 0;
  let epicerieCAHT = 0;
  let merchCA = 0;
  let merchCAHT = 0;
  let fromagerieTx = 0;
  let snackingTx = 0;
  let epicerieTx = 0;
  let merchTx = 0;
  let margeHT = 0;
  let margeFromagerieHT = 0;
  let margeSnackingHT = 0;
  let margeEpicerieHT = 0;
  let margeMerchHT = 0;
  let margeCoveredCAHT = 0;
  let margeCoveredFromagerieCAHT = 0;
  let margeCoveredSnackingCAHT = 0;
  let margeCoveredEpicerieCAHT = 0;
  let margeCoveredMerchCAHT = 0;
  for (const sale of sales) {
    let saleHasFromagerie = false;
    let saleHasSnacking = false;
    let saleHasEpicerie = false;
    let saleHasMerch = false;
    for (const line of sale.lines ?? []) {
      if (line.line_type !== "sale") continue;
      // ati_price is already net of discount_ati_price; same convention for
      // price_excl_tax. Verified against the POS to the cent.
      const amountTTC = line.ati_price;
      const amountHT = line.price_excl_tax;
      ca += amountTTC;
      caHT += amountHT;
      const product = productLookup.get(line.product_id);
      const seg = product ? segmentOf(product.categoryId) : fallbackSegment;
      if (seg === "Fromagerie") {
        fromagerieCA += amountTTC;
        fromagerieCAHT += amountHT;
        saleHasFromagerie = true;
      } else if (seg === "Épicerie") {
        epicerieCA += amountTTC;
        epicerieCAHT += amountHT;
        saleHasEpicerie = true;
      } else if (seg === "Merch") {
        merchCA += amountTTC;
        merchCAHT += amountHT;
        saleHasMerch = true;
      } else {
        snackingCA += amountTTC;
        snackingCAHT += amountHT;
        saleHasSnacking = true;
      }
      // Gross margin: purchase_price_excl_tax is unit cost HT.
      // Only include lines where the cost is set (> 0).
      if (line.purchase_price_excl_tax > 0) {
        const costHT = line.quantity * line.purchase_price_excl_tax;
        const lineMargeHT = amountHT - costHT;
        margeHT += lineMargeHT;
        margeCoveredCAHT += amountHT;
        if (seg === "Fromagerie") { margeFromagerieHT += lineMargeHT; margeCoveredFromagerieCAHT += amountHT; }
        else if (seg === "Épicerie") { margeEpicerieHT += lineMargeHT; margeCoveredEpicerieCAHT += amountHT; }
        else if (seg === "Merch") { margeMerchHT += lineMargeHT; margeCoveredMerchCAHT += amountHT; }
        else { margeSnackingHT += lineMargeHT; margeCoveredSnackingCAHT += amountHT; }
      }
    }
    if (saleHasFromagerie) fromagerieTx++;
    if (saleHasSnacking) snackingTx++;
    if (saleHasEpicerie) epicerieTx++;
    if (saleHasMerch) merchTx++;
  }
  const tx = sales.length;
  return {
    date: fiscalDate,
    ca: Math.round(ca),
    caHT: Math.round(caHT * 100) / 100,
    tx,
    avgTicket: tx ? ca / tx : 0,
    avgTicketHT: tx ? caHT / tx : 0,
    fromagerieCA: Math.round(fromagerieCA),
    fromagerieCAHT: Math.round(fromagerieCAHT * 100) / 100,
    snackingCA: Math.round(snackingCA),
    snackingCAHT: Math.round(snackingCAHT * 100) / 100,
    epicerieCA: Math.round(epicerieCA),
    epicerieCAHT: Math.round(epicerieCAHT * 100) / 100,
    merchCA: Math.round(merchCA),
    merchCAHT: Math.round(merchCAHT * 100) / 100,
    fromagerieTx,
    snackingTx,
    epicerieTx,
    merchTx,
    margeHT: Math.round(margeHT * 100) / 100,
    margeFromagerieHT: Math.round(margeFromagerieHT * 100) / 100,
    margeSnackingHT: Math.round(margeSnackingHT * 100) / 100,
    margeEpicerieHT: Math.round(margeEpicerieHT * 100) / 100,
    margeMerchHT: Math.round(margeMerchHT * 100) / 100,
    margeCoveredCAHT: Math.round(margeCoveredCAHT * 100) / 100,
    margeCoveredFromagerieCAHT: Math.round(margeCoveredFromagerieCAHT * 100) / 100,
    margeCoveredSnackingCAHT: Math.round(margeCoveredSnackingCAHT * 100) / 100,
    margeCoveredEpicerieCAHT: Math.round(margeCoveredEpicerieCAHT * 100) / 100,
    margeCoveredMerchCAHT: Math.round(margeCoveredMerchCAHT * 100) / 100,
  };
}

/**
 * Hourly profile averaged over the last N closed days. APITIC doesn't give us
 * today's data, so the intraday chart shows a typical day instead of a live
 * curve that would always drift to zero in the right half.
 */
function rollupHourlyAverage(
  salesByDate: Map<string, ApiticSale[]>,
  endDateExclusive: string,
  daysBack: number,
): StoreHourly[] {
  const buckets = new Map<number, { ca: number; tx: number }>();
  for (let h = 7; h <= 19; h++) buckets.set(h, { ca: 0, tx: 0 });
  const seenDates = new Set<string>();
  const fromDate = subtractDays(endDateExclusive, daysBack);
  for (const [date, sales] of salesByDate) {
    if (date < fromDate || date >= endDateExclusive) continue;
    if (sales.length === 0) continue;
    seenDates.add(date);
    for (const sale of sales) {
      const h = parisHour(sale.datetime_paid || sale.datetime_created);
      if (h < 7 || h > 19) continue;
      const b = buckets.get(h);
      if (!b) continue;
      let amount = 0;
      for (const line of sale.lines ?? []) {
        if (line.line_type !== "sale") continue;
        amount += line.ati_price;
      }
      b.ca += amount;
      b.tx += 1;
    }
  }
  const n = Math.max(1, seenDates.size);
  const hourly: StoreHourly[] = [];
  for (let h = 7; h <= 19; h++) {
    const b = buckets.get(h)!;
    hourly.push({
      hour: h,
      ca: Math.round(b.ca / n),
      tx: Math.round(b.tx / n),
      done: true, // every bucket has data — it's a profile, not a live curve
    });
  }
  return hourly;
}

// ────────────────────────────────────────────────────────────────────────
// Top products aggregation
// ────────────────────────────────────────────────────────────────────────

// Returns the Oct-1 start date of the fiscal year containing `date`.
// FY runs Oct 1 → Sep 30.
function fiscalYearStart(date: string): string {
  const [y, m] = date.split("-").map(Number);
  const fyYear = m >= 10 ? y : y - 1;
  return `${fyYear}-10-01`;
}

// Count calendar days in [from, to] inclusive.
function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  return Math.max(1, Math.round((b.getTime() - a.getTime()) / 86400000) + 1);
}

function buildTopProducts(
  salesByDate: Map<string, ApiticSale[]>,
  productLookup: ProductLookup,
  categoryLookup: CategoryLookup,
  segmentOf: (categoryId: number, name?: string) => Segment,
  today: string,
): InternalProduct[] {
  type Agg = {
    unitsToday: number;
    units7d: number;
    units30d: number;
    revenue7d: number;
    revenue30d: number;
    revenue7dHT: number;
    revenue30dHT: number;
    units90d: number;
    revenue90d: number;
    revenue90dHT: number;
    unitsExercice: number;
    revenueExercice: number;
    revenueExerciceHT: number;
    unitsExerciceN1: number;
    revenueExerciceN1: number;
    revenueExerciceN1HT: number;
    hasFractionalQty: boolean;
  };
  const totals = new Map<number, Agg>();

  const cutoff7  = subtractDays(today, 6);
  const cutoff30 = subtractDays(today, 29);
  const cutoff90 = subtractDays(today, 89);

  // Current FY: Oct 1 of current year → yesterday
  const fyStart  = fiscalYearStart(today);
  const fyEnd    = today; // salesByDate keyed up to yesterday; today row won't exist
  // Prior FY: Oct 1 N-1 → Sep 30 N-1 (full year)
  const fyN1Start = fiscalYearStart(subtractDays(fyStart, 1)); // Oct 1 of prior FY
  const fyN1End   = subtractDays(fyStart, 1);                  // Sep 30

  const exerciceDays   = daysBetween(fyStart, today);
  const exerciceN1Days = daysBetween(fyN1Start, fyN1End);

  for (const [date, sales] of salesByDate) {
    const inLast7       = date >= cutoff7;
    const inLast30      = date >= cutoff30;
    const inLast90      = date >= cutoff90;
    const isToday       = date === today;
    const inExercice    = date >= fyStart && date < fyEnd;
    const inExerciceN1  = date >= fyN1Start && date <= fyN1End;

    for (const sale of sales) {
      for (const line of sale.lines ?? []) {
        if (line.line_type !== "sale") continue;
        const t: Agg = totals.get(line.product_id) ?? {
          unitsToday: 0,
          units7d: 0, units30d: 0, units90d: 0,
          revenue7d: 0, revenue30d: 0, revenue90d: 0,
          revenue7dHT: 0, revenue30dHT: 0, revenue90dHT: 0,
          unitsExercice: 0, revenueExercice: 0, revenueExerciceHT: 0,
          unitsExerciceN1: 0, revenueExerciceN1: 0, revenueExerciceN1HT: 0,
          hasFractionalQty: false,
        };
        const qty = line.quantity;
        const amountTTC = line.ati_price;
        const amountHT  = line.price_excl_tax;
        if (!Number.isInteger(qty)) t.hasFractionalQty = true;
        if (isToday) t.unitsToday += qty;
        if (inLast7)  { t.units7d  += qty; t.revenue7d  += amountTTC; t.revenue7dHT  += amountHT; }
        if (inLast30) { t.units30d += qty; t.revenue30d += amountTTC; t.revenue30dHT += amountHT; }
        if (inLast90) { t.units90d += qty; t.revenue90d += amountTTC; t.revenue90dHT += amountHT; }
        if (inExercice)   { t.unitsExercice   += qty; t.revenueExercice   += amountTTC; t.revenueExerciceHT   += amountHT; }
        if (inExerciceN1) { t.unitsExerciceN1 += qty; t.revenueExerciceN1 += amountTTC; t.revenueExerciceN1HT += amountHT; }
        totals.set(line.product_id, t);
      }
    }
  }

  const out: InternalProduct[] = [];
  for (const [productId, agg] of totals) {
    const product = productLookup.get(productId);
    if (!product) continue;
    const category = categoryLookup.get(product.categoryId);
    const segment = segmentOf(product.categoryId, category?.name);
    out.push({
      name: product.name,
      segment,
      category: category?.name ?? "—",
      unit: agg.hasFractionalQty ? "au poids" : "pièce",
      price: product.price,
      unitsToday: agg.unitsToday,
      units7d: agg.units7d,
      units30d: agg.units30d,
      revenue7d:  Math.round(agg.revenue7d),
      revenue30d: Math.round(agg.revenue30d),
      revenue7dHT:  Math.round(agg.revenue7dHT),
      revenue30dHT: Math.round(agg.revenue30dHT),
      units90d: agg.units90d,
      revenue90d:    Math.round(agg.revenue90d),
      revenue90dHT:  Math.round(agg.revenue90dHT),
      unitsExercice:    agg.unitsExercice,
      revenueExercice:  Math.round(agg.revenueExercice),
      revenueExerciceHT: Math.round(agg.revenueExerciceHT),
      exerciceDays,
      unitsExerciceN1:    agg.unitsExerciceN1,
      revenueExerciceN1:  Math.round(agg.revenueExerciceN1),
      revenueExerciceN1HT: Math.round(agg.revenueExerciceN1HT),
      exerciceN1Days,
    });
  }
  return out.sort((a, b) => b.revenue30d - a.revenue30d);
}

// ────────────────────────────────────────────────────────────────────────
// "Formules lunch" detection — flag products whose name matches
//   /menu.*grilled/i  → grilled  (Menu Grilled)
//   /menu.*baguette/i → baguette (Menu Baguette)
// Aggregates revenue + units per formule over a window so we can show the
// formule penetration as a share of the snacking pie.
// ────────────────────────────────────────────────────────────────────────

const FORMULE_PATTERNS: { kind: FormuleKind; re: RegExp }[] = [
  { kind: "grilled", re: /menu.*grilled/i },
  { kind: "baguette", re: /menu.*baguette/i },
];

// Broader patterns for production recommendation: menu + standalone.
const PROD_GRILLED_RE = /grilled/i;
const PROD_SANDWICH_RE = /baguette/i;

function classifyFormule(name: string): FormuleKind | null {
  for (const { kind, re } of FORMULE_PATTERNS) {
    if (re.test(name)) return kind;
  }
  return null;
}

function buildFormuleStats(
  salesByDate: Map<string, ApiticSale[]>,
  endDateExclusive: string,
  daysBack: number,
  productLookup: ProductLookup,
  daily: StoreDaily[],
): FormuleStats {
  const fromDate = subtractDays(endDateExclusive, daysBack);
  // Resolve product_id → formule kind once.
  const productFormule = new Map<number, FormuleKind>();
  for (const [id, info] of productLookup) {
    const k = classifyFormule(info.name);
    if (k) productFormule.set(id, k);
  }

  const byKind: FormuleStats["byKind"] = {
    grilled: { units: 0, ca: 0, caHT: 0 },
    baguette: { units: 0, ca: 0, caHT: 0 },
  };

  // Numerator: walk the sales in the window, sum formule units & CA.
  for (const [date, sales] of salesByDate) {
    if (date < fromDate || date >= endDateExclusive) continue;
    for (const sale of sales) {
      for (const line of sale.lines ?? []) {
        if (line.line_type !== "sale") continue;
        const formule = productFormule.get(line.product_id);
        if (!formule) continue;
        byKind[formule].units += line.quantity;
        byKind[formule].ca += line.ati_price;
        byKind[formule].caHT += line.price_excl_tax;
      }
    }
  }

  // Denominators: take from the rolled-up daily series (consistent with the
  // segment routing the rest of the dashboard uses).
  const windowDaily = daily.filter(
    (d) => d.date >= fromDate && d.date < endDateExclusive,
  );
  const snackingCA = windowDaily.reduce((s, d) => s + d.snackingCA, 0);
  const snackingCAHT = windowDaily.reduce(
    (s, d) => s + (d.snackingCAHT ?? 0),
    0,
  );
  const snackingTx = windowDaily.reduce(
    (s, d) => s + (d.snackingTx ?? 0),
    0,
  );

  const lastDate =
    windowDaily.length > 0 ? windowDaily[windowDaily.length - 1].date : "";

  return {
    endDate: lastDate,
    days: daysBack,
    byKind,
    snackingCA,
    snackingCAHT,
    snackingTx,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Payment split aggregated over a window of recent days (since APITIC
// doesn't expose today's tickets we can't build a live "today" donut).
// ────────────────────────────────────────────────────────────────────────

const PAYMENT_KEYWORDS: { method: PaymentMethod; keywords: string[] }[] = [
  { method: "Virement", keywords: ["virement", "vir "] },
  { method: "Tickets resto", keywords: ["ticket", "resto", "swile", "edenred"] },
  { method: "Espèces", keywords: ["espèce", "espece", "cash", "liquide"] },
  { method: "Carte bancaire", keywords: ["carte", "cb", "bancaire", "card"] },
];

function classifyPayment(name: string): PaymentMethod {
  const n = name.toLowerCase();
  for (const { method, keywords } of PAYMENT_KEYWORDS) {
    if (keywords.some((k) => n.includes(k))) return method;
  }
  return "Carte bancaire"; // safe default — most transactions are CB
}

function buildPayments(
  salesByDate: Map<string, ApiticSale[]>,
  endDateExclusive: string,
  daysBack: number,
  paymentLookup: PaymentLookup,
): PaymentSplit[] {
  const totals: Record<PaymentMethod, number> = {
    "Carte bancaire": 0,
    "Virement": 0,
    "Espèces": 0,
    "Tickets resto": 0,
  };
  // Track aggregated TTC and HT across the window so we can scale payment
  // amounts to HT using the realised VAT ratio.
  let totalTTC = 0;
  let totalHT = 0;
  const fromDate = subtractDays(endDateExclusive, daysBack);
  for (const [date, sales] of salesByDate) {
    if (date < fromDate || date >= endDateExclusive) continue;
    for (const sale of sales) {
      for (const line of sale.lines ?? []) {
        if (line.line_type !== "sale") continue;
        totalTTC += line.ati_price;
        totalHT += line.price_excl_tax;
      }
      for (const p of sale.payments ?? []) {
        const name = paymentLookup.get(p.payment_mean_id)?.name ?? "";
        const method = classifyPayment(name);
        totals[method] += p.amount;
      }
    }
  }
  const htRatio = totalTTC > 0 ? totalHT / totalTTC : 1;
  const total =
    totals["Carte bancaire"] +
    totals["Virement"] +
    totals["Espèces"] +
    totals["Tickets resto"];
  const list: PaymentSplit[] = (
    [
      "Carte bancaire",
      "Virement",
      "Espèces",
      "Tickets resto",
    ] as PaymentMethod[]
  ).map((method) => ({
    method,
    share: total ? totals[method] / total : 0,
    amount: totals[method],
    amountHT: totals[method] * htRatio,
  }));
  return list;
}

// ────────────────────────────────────────────────────────────────────────
// Per-store aggregate
// ────────────────────────────────────────────────────────────────────────

type AggregateMode =
  | { kind: "read" } // only read what's in cache; always refresh today
  | { kind: "warm"; from: string; to: string }; // fetch and cache this range

async function aggregateOneStore(
  accountId: string,
  storeMeta: Store,
  now: Date,
  segmentMapper: ReturnType<typeof buildSegmentMapper>,
  mode: AggregateMode = { kind: "read" },
): Promise<StoreData> {
  // APITIC doesn't expose the current fiscal day, so the series ends at
  // yesterday and "today" is never present in the dashboard.
  const today = parisDate(now);
  const lastDay = subtractDays(today, 1);
  const rollingStart = subtractDays(lastDay, HISTORY_DAYS - 1);
  const fyStart = fiscalWindowStart(lastDay);
  const start = fyStart < rollingStart ? fyStart : rollingStart;
  const dates = listDates(start, lastDay);

  // 1. Reference data: products/categories/payment_means are cached in PG
  // with a 24h TTL. During APITIC blackouts (or any transient failure) we
  // serve the previous snapshot so segment routing keeps working.
  const [products, categories, paymentMeans] = await Promise.all([
    getOrFetchRefs<ApiticProduct>(accountId, "products", () =>
      fetchProducts(accountId),
    ).catch(() => [] as ApiticProduct[]),
    getOrFetchRefs<ApiticCategory>(accountId, "categories", () =>
      fetchCategories(accountId),
    ).catch(() => [] as ApiticCategory[]),
    getOrFetchRefs<ApiticPaymentMean>(accountId, "payment_means", () =>
      fetchPaymentMeans(accountId),
    ).catch(() => [] as ApiticPaymentMean[]),
  ]);

  const productLookup: ProductLookup = new Map(
    products.map((p) => [
      p.id,
      { name: p.name, categoryId: p.category_id, price: p.ati_price },
    ]),
  );
  const categoryLookup: CategoryLookup = new Map(
    categories.map((c) => [c.id, { name: c.name }]),
  );
  const paymentLookup: PaymentLookup = new Map(
    paymentMeans.map((p) => [p.id, { name: p.name }]),
  );

  const segmentOf = (categoryId: number, name?: string) =>
    segmentMapper.segmentForCategory(
      categoryId,
      name ?? categoryLookup.get(categoryId)?.name,
    );

  // 2. Fetch sales per day.
  // In READ mode we only read what's already cached (fast) and always
  // refresh today (live). Missing historical days are treated as "no data".
  // In WARM mode we actively fetch the requested date range and cache it.
  const salesByDate = new Map<string, ApiticSale[]>();
  const cached = await listCachedDates(accountId, dates);

  async function fetchOne(date: string) {
    try {
      const sales = await getOrFetchSales(accountId, date, () =>
        fetchSalesForDate(accountId, date),
      );
      salesByDate.set(date, sales);
    } catch {
      salesByDate.set(date, []);
    }
  }

  // Batch-read every cached historical date in one query (no N+1).
  const cachedDates = dates.filter((d) => cached.has(d));
  const cacheBatch = await readSalesCacheBatch(accountId, cachedDates);
  for (const [date, sales] of cacheBatch) salesByDate.set(date, sales);

  if (mode.kind === "read") {
    // Auto-fetch any missing date in the last 45 days. The bootstrap warms
    // older history; new days (= "yesterday" each morning, plus anything
    // that failed during a previous blackout) are picked up here. We cap at
    // 45 days so the request doesn't accidentally hammer APITIC if the
    // cache was wiped.
    const tailWindowDays = 45;
    const tailFromDate = subtractDays(lastDay, tailWindowDays - 1);
    const missingTail = dates.filter(
      (d) => d >= tailFromDate && !salesByDate.has(d),
    );
    if (missingTail.length > 0) {
      await Promise.all(missingTail.map((d) => fetchOne(d)));
    }
    // Historique ancien manquant (ex. début d'exercice jamais bootstrappé) :
    // on le récupère par lots, à partir de l'ouverture du magasin.
    const openedFloor = getOpenedOverride(storeMeta.id) ?? storeMeta.openedDate;
    const missingOld = dates
      .filter((d) => d < tailFromDate && d >= openedFloor && !salesByDate.has(d))
      .slice(0, BACKFILL_PER_REQUEST);
    if (missingOld.length > 0) {
      await Promise.all(missingOld.map((d) => fetchOne(d)));
    }
    for (const date of dates) {
      if (!salesByDate.has(date)) salesByDate.set(date, []);
    }
  } else {
    // warm: re-fetch the requested range, ignore cache for that window
    const warmSet = new Set(listDates(mode.from, mode.to));
    await Promise.all(
      dates.map(async (date) => {
        if (warmSet.has(date)) {
          await fetchOne(date);
        } else if (!salesByDate.has(date)) {
          salesByDate.set(date, []);
        }
      }),
    );
  }

  // 2b. Determine the effective opening date.
  // 1) Operator env override wins (APITIC_OPENED_<STOREID>).
  // 2) Otherwise use storeMeta.openedDate as the floor. firstSaleDate from
  //    cache can only push the date earlier (incomplete cache shouldn't make
  //    a store appear newer than it really is).
  let firstSaleDate: string | null = null;
  for (const date of dates) {
    if ((salesByDate.get(date) ?? []).length > 0) {
      firstSaleDate = date;
      break;
    }
  }
  const override = getOpenedOverride(storeMeta.id);
  const effectiveOpenedDate =
    override ??
    (firstSaleDate && firstSaleDate < storeMeta.openedDate
      ? firstSaleDate
      : storeMeta.openedDate);
  const openedTs = new Date(`${effectiveOpenedDate}T00:00:00Z`).getTime();

  // 3. Build StoreDaily[] — mark anything before the first sale as `closed`,
  //    and enrich each open day with per-day formule + payment breakdown so
  //    the UI can aggregate them over any selected period without a server round-trip.
  const daily: StoreDaily[] = dates.map((date) => {
    const dTs = new Date(`${date}T00:00:00Z`).getTime();
    if (dTs < openedTs) {
      return {
        date,
        ca: 0,
        caHT: 0,
        tx: 0,
        avgTicket: 0,
        avgTicketHT: 0,
        fromagerieCA: 0,
        fromagerieCAHT: 0,
        snackingCA: 0,
        snackingCAHT: 0,
        closed: true,
      };
    }
    const sales = salesByDate.get(date) ?? [];
    const base = rollupDay(
      sales,
      date,
      productLookup,
      (id) => segmentOf(id, categoryLookup.get(id)?.name),
      segmentMapper.defaultSegment,
    );

    // Per-day formule and payment breakdown for period-aware UI aggregation.
    let grilledUnits = 0, grilledCA = 0, grilledCAHT = 0;
    let baguetteUnits = 0, baguetteCA = 0, baguetteCAHT = 0;
    let prodGrilledUnits = 0, prodSandwichUnits = 0;
    let cbAmount = 0, virementAmount = 0, especesAmount = 0, ticketsRestoAmount = 0;
    for (const sale of sales) {
      for (const line of sale.lines ?? []) {
        if (line.line_type !== "sale") continue;
        const product = productLookup.get(line.product_id);
        if (!product) continue;
        const k = classifyFormule(product.name);
        if (k === "grilled") { grilledUnits += line.quantity; grilledCA += line.ati_price; grilledCAHT += line.price_excl_tax; }
        else if (k === "baguette") { baguetteUnits += line.quantity; baguetteCA += line.ati_price; baguetteCAHT += line.price_excl_tax; }
        if (PROD_GRILLED_RE.test(product.name)) prodGrilledUnits += line.quantity;
        if (PROD_SANDWICH_RE.test(product.name)) prodSandwichUnits += line.quantity;
      }
      for (const p of sale.payments ?? []) {
        const name = paymentLookup.get(p.payment_mean_id)?.name ?? "";
        const method = classifyPayment(name);
        if (method === "Carte bancaire") cbAmount += p.amount;
        else if (method === "Virement") virementAmount += p.amount;
        else if (method === "Espèces") especesAmount += p.amount;
        else if (method === "Tickets resto") ticketsRestoAmount += p.amount;
      }
    }

    return {
      ...base,
      grilledUnits,
      grilledCA: Math.round(grilledCA),
      grilledCAHT: Math.round(grilledCAHT * 100) / 100,
      baguetteUnits,
      baguetteCA: Math.round(baguetteCA),
      baguetteCAHT: Math.round(baguetteCAHT * 100) / 100,
      prodGrilledUnits,
      prodSandwichUnits,
      cbAmount: Math.round(cbAmount * 100) / 100,
      virementAmount: Math.round(virementAmount * 100) / 100,
      especesAmount: Math.round(especesAmount * 100) / 100,
      ticketsRestoAmount: Math.round(ticketsRestoAmount * 100) / 100,
    };
  });

  // 3b. Inject Uber Eats data for Endoume (additive to POS data).
  if (storeMeta.id === "endoume") {
    const ueRows = await getUberEatsForStore(storeMeta.id, start, lastDay);
    for (const d of daily) {
      const ue = ueRows.get(d.date);
      if (!ue || d.closed) continue;
      const ueHT = Math.round((ue.salesTtc / (1 + UE_VAT_RATE)) * 100) / 100;
      d.ca += Math.round(ue.salesTtc);
      d.caHT += ueHT;
      d.tx += ue.ticketCount;
      d.snackingCA += Math.round(ue.salesTtc);
      d.snackingCAHT = (d.snackingCAHT ?? 0) + ueHT;
      d.avgTicket = d.tx ? d.ca / d.tx : 0;
      d.avgTicketHT = d.tx ? d.caHT / d.tx : 0;
      d.uberEatsCa = Math.round(ue.salesTtc);
      d.uberEatsTx = ue.ticketCount;
    }
  }

  // 4. Intraday profiles: 7-day, 30-day (default), 90-day windows.
  const hourly7d = rollupHourlyAverage(salesByDate, today, 7);
  const hourly = rollupHourlyAverage(salesByDate, today, 30);
  const hourly90d = rollupHourlyAverage(salesByDate, today, 90);

  // 5. Top products + payments — both aggregate the last 30 closed days too.
  const topProducts = buildTopProducts(
    salesByDate,
    productLookup,
    categoryLookup,
    segmentOf,
    lastDay,
  );
  const payments = buildPayments(salesByDate, today, 30, paymentLookup);

  // Formules lunch — same 30-day window as payments/intraday for consistency.
  const formules = buildFormuleStats(
    salesByDate,
    today,
    30,
    productLookup,
    daily,
  );

  // Use env override if set; otherwise trust storeMeta.opened (the operator
  // knows the real date). firstSaleDate from cache is unreliable when the
  // bootstrap is incomplete — it would show the first *cached* day, not the
  // actual opening day.
  const openedLabel = override
    ? new Intl.DateTimeFormat("fr-FR", { month: "short", year: "numeric" }).format(
        new Date(`${override}T12:00:00Z`),
      )
    : storeMeta.opened;

  return {
    id: storeMeta.id,
    name: storeMeta.name,
    fullName: storeMeta.fullName,
    address: storeMeta.address,
    opened: openedLabel,
    openedDate: effectiveOpenedDate,
    daily,
    hourly,
    hourly7d,
    hourly90d,
    topProducts,
    payments,
    formules,
  };
}

// ────────────────────────────────────────────────────────────────────────
// Public surface
// ────────────────────────────────────────────────────────────────────────

export function listConfiguredStores(): Store[] {
  return getConfiguredStoreLinks().map(({ meta }) => ({
    id: meta.id,
    name: meta.name,
    fullName: meta.fullName,
    address: meta.address,
    opened: meta.opened,
    openedDate: meta.openedDate,
  }));
}

/**
 * Warms the cache for a date range without doing the full aggregation
 * computation. Returns the number of dates fetched + skipped.
 */
export async function warmStore(
  storeId: string,
  fromDate: string,
  toDate: string,
  opts: { force?: boolean; ignoreBlackout?: boolean } = {},
): Promise<{ storeId: string; fetched: number; skipped: number; failed: number; from: string; to: string }> {
  const link = getConfiguredStoreLinks().find((l) => l.storeId === storeId);
  if (!link) {
    return { storeId, fetched: 0, skipped: 0, failed: 0, from: fromDate, to: toDate };
  }
  const accountId = link.accountId;
  const dates = listDates(fromDate, toDate);
  const cached = opts.force ? new Set<string>() : await listCachedDates(accountId, dates);
  let fetched = 0;
  let skipped = 0;
  let failed = 0;
  await Promise.all(
    dates.map(async (date) => {
      if (cached.has(date)) {
        skipped++;
        return;
      }
      try {
        const sales = await fetchSalesForDate(accountId, date, { ignoreBlackout: opts.ignoreBlackout });
        await writeSalesCache(accountId, date, sales);
        fetched++;
      } catch (err) {
        const e = err as { name?: string; message?: string };
        console.warn(
          `[warmStore] ${storeId} ${date} failed: ${e?.name ?? "?"} ${e?.message ?? ""}`,
        );
        failed++;
      }
    }),
  );
  return { storeId, fetched, skipped, failed, from: fromDate, to: toDate };
}

export async function aggregateStore(
  storeId: string,
  now: Date = new Date(),
): Promise<StoreData | null> {
  const link = getConfiguredStoreLinks().find((l) => l.storeId === storeId);
  if (!link) return null;
  const mapper = buildSegmentMapper();
  return aggregateOneStore(link.accountId, link.meta, now, mapper);
}

export async function aggregateAllStores(
  now: Date = new Date(),
): Promise<StoreData[]> {
  const links = getConfiguredStoreLinks();
  const mapper = buildSegmentMapper();
  // Run stores in parallel — http.ts caps concurrency across all in-flight calls.
  return Promise.all(
    links.map((l) => aggregateOneStore(l.accountId, l.meta, now, mapper)),
  );
}

/** Convenience: round-trip the live /accounts endpoint for the discover route. */
export async function dumpAccounts() {
  return fetchAccounts();
}

export async function dumpCategoriesForFirstAccount() {
  const accounts = await fetchAccounts();
  if (accounts.length === 0) return null;
  const categories = await fetchCategories(accounts[0].id);
  return { account: accounts[0], categories };
}
