// Haalt de Belgische Day-Ahead (EPEX SPOT BE) kwartierprijzen op via de
// publieke Energy-Charts API (Fraunhofer ISE) en schrijft data/prices.json.
// Gebruik: node scripts/fetch-prices.mjs [aantalDagenHistoriek]
//
// De API is geregeld traag of tijdelijk onbereikbaar. Daarom: een tweede poging, en daarna
// de laatst gepubliceerde prijzen, aangevuld met de ontbrekende dagen van Nord Pool
// (zelfde prijs door de Europese marktkoppeling, maar slechts ~2 maanden historiek).
import { appendFile, writeFile, mkdir } from "node:fs/promises";
import https from "node:https";

const DAYS = Number(process.argv[2] ?? 90);
const PUBLISHED_URL = "https://peteriron.github.io/energie-tarieven-dashboard/data/prices.json";
const TIMEOUT_MS = 60_000; // per poging, verbinden inbegrepen
const WAITS_S = [15]; // wachttijd na elke mislukte poging (dus 2 pogingen)
const MAX_WAIT_S = 120;

const day = 86400_000;
const fmt = (d) => d.toISOString().slice(0, 10);
const start = new Date(Date.now() - DAYS * day);
const end = new Date(Date.now() + 2 * day); // inclusief morgen zodra gepubliceerd
const url = `https://api.energy-charts.info/price?bzn=BE&start=${fmt(start)}&end=${fmt(end)}`;

// Verlopen = de prijs van het huidige kwartier ontbreekt.
const isExpired = (points) => (points.at(-1)[0] + 900) * 1000 <= Date.now();
const belgianDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit" });

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));

// node:https in plaats van fetch: fetch breekt het verbinden af na 10 s (en 250 ms per
// IP-adres), terwijl deze API soms meer dan 30 s nodig heeft om een verbinding te aanvaarden.
async function getJson(target) {
  const res = await new Promise((resolve, reject) => {
    https
      .get(target, {
        headers: { "User-Agent": "energie-tarieven-dashboard" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        autoSelectFamilyAttemptTimeout: 60_000,
      }, resolve)
      .on("error", reject);
  });
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  if (![200, 204].includes(res.statusCode)) {
    const err = new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200).replace(/\s+/g, " ")}`);
    // andere 4xx-fouten lossen zichzelf niet op
    err.permanent = res.statusCode >= 400 && res.statusCode < 500 && ![408, 429].includes(res.statusCode);
    err.retryAfter = Number(res.headers["retry-after"]) || 0;
    throw err;
  }
  return body ? JSON.parse(body) : null; // Nord Pool: 204 zonder inhoud = nog niet gepubliceerd
}

async function withRetry(label, waits, fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const reason = err.name === "AbortError" ? `geen antwoord binnen ${TIMEOUT_MS / 1000} s` : err.message || err.code;
      console.log(`${label}: poging ${i + 1}/${waits.length + 1} mislukt: ${reason}`);
      if (err.permanent || i >= waits.length) throw new Error(`${label}: ${reason}`);
      const wait = Math.min(Math.max(waits[i], err.retryAfter ?? 0), MAX_WAIT_S);
      console.log(`Nieuwe poging over ${wait} s`);
      await sleep(wait);
    }
  }
}

async function fetchFresh() {
  const json = await getJson(url);
  if (!Array.isArray(json?.unix_seconds) || !Array.isArray(json.price)) throw new Error("Onverwacht antwoord van API");
  const points = [];
  json.unix_seconds.forEach((t, i) => {
    const p = json.price[i];
    if (typeof p === "number" && Number.isFinite(p)) points.push([t, p]);
  });
  if (points.length < 96) throw new Error(`Te weinig datapunten (${points.length})`);
  if (isExpired(points)) throw new Error("De prijs van het huidige kwartier ontbreekt");
  return {
    updated: new Date().toISOString(),
    source: "EPEX SPOT Day-Ahead België via Energy-Charts (Fraunhofer ISE)",
    license: json.license_info ?? null,
    unit: "EUR/MWh",
    points,
  };
}

// Behoudt het oude `updated`-tijdstip, zodat het dashboard de data als verouderd toont.
async function fetchPublished() {
  const data = await getJson(`${PUBLISHED_URL}?ts=${Date.now()}`);
  if (!Array.isArray(data?.points) || data.points.length < 96 || !data.updated) throw new Error("Ongeldige gepubliceerde data");
  return data;
}

// Eén Belgische leveringsdag bij Nord Pool; leeg zolang de prijzen niet definitief zijn.
async function fetchNordPoolDay(date) {
  const json = await getJson(`https://dataportal-api.nordpoolgroup.com/api/DayAheadPriceIndices?date=${date}&market=DayAhead&indexNames=BE&currency=EUR&resolutionInMinutes=15`);
  if (!json) return [];
  if (!Array.isArray(json.multiIndexEntries)) throw new Error("Onverwacht antwoord van Nord Pool");
  if (!json.areaStates?.some((s) => s.state === "Final" && s.areas?.includes("BE"))) return [];
  return json.multiIndexEntries
    .map((e) => [Date.parse(e.deliveryStart) / 1000, e.entryPerArea?.BE])
    .filter(([t, p]) => Number.isFinite(t) && Number.isFinite(p));
}

// Vult de gepubliceerde prijzen aan, van de laatste gekende dag tot en met morgen.
async function addNordPool(old) {
  const dates = new Set();
  const until = Date.now() + day;
  for (let t = Math.min(old.points.at(-1)[0] * 1000, Date.now()); t < until; t += day / 2) dates.add(belgianDate.format(t));
  dates.add(belgianDate.format(until));

  const merged = new Map(old.points);
  let added = 0;
  for (const date of dates) {
    try {
      const points = await withRetry(`Nord Pool ${date}`, [5], () => fetchNordPoolDay(date));
      for (const [t, p] of points) merged.set(t, p);
      added += points.length;
    } catch (err) {
      console.log(`::warning::${err.message}`);
    }
  }
  if (!added) return old;
  const from = belgianDate.format(start); // hele dagen, zoals bij Energy-Charts
  const points = [...merged].filter(([t]) => belgianDate.format(t * 1000) >= from).sort((a, b) => a[0] - b[0]);
  // Zonder huidig kwartier blijft het oude `updated` staan: de data is dan nog altijd verouderd.
  if (isExpired(points)) return { ...old, points };
  return {
    ...old,
    updated: new Date().toISOString(),
    source: "EPEX SPOT Day-Ahead België via Energy-Charts (Fraunhofer ISE), recentste dagen via Nord Pool",
    points,
  };
}

let data;
try {
  data = await withRetry("Energy-Charts", WAITS_S, fetchFresh);
} catch (err) {
  const old = await withRetry("Gepubliceerde prijzen", [5, 15], fetchPublished);
  console.log(`::warning::${err.message}. Prijzen van ${old.updated} worden hergebruikt en aangevuld via Nord Pool.`);
  data = await addNordPool(old);
}

const lastT = data.points.at(-1)[0];
// De workflow faalt bij verlopen prijzen pas ná publicatie.
const expired = isExpired(data.points);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `expired=${expired}\n`);

await mkdir(new URL("../data/", import.meta.url), { recursive: true });
await writeFile(new URL("../data/prices.json", import.meta.url), JSON.stringify(data));
console.log(`OK: ${data.points.length} kwartierprijzen, laatste kwartier ${new Date(lastT * 1000).toISOString()}`);
