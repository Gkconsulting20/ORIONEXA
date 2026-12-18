// Garde-fous qualité de la newsletter ORIONEXA (décision Cap, 18 déc. 2026).
//
// Contexte : la n° 9 du 18 déc. 2026 ne contenait qu'une information de la
// semaine sur 8, avec recyclage de la n° 8, parce que la recherche Serper
// n'avait ni filtre de date, ni tri par âge, ni mémoire des numéros
// précédents, ni contrôle avant envoi. Ce module contient la logique pure
// (testable sans réseau) qui corrige ces quatre défauts, plus la salutation
// abonné (« Bonjour Administrateur » ne doit plus jamais partir).

export const FRESH_WINDOW_DAYS = 7;
export const FALLBACK_WINDOW_DAYS = 14;
export const MIN_FRESH_SOURCES = 5;
export const ANTI_RECYCLE_ISSUES = 4;

const DAY_MS = 86400000;

const MONTHS = {
  jan: 0, janv: 0, janvier: 0, january: 0,
  feb: 1, fev: 1, fevr: 1, fevrier: 1, february: 1,
  mar: 2, mars: 2, march: 2,
  apr: 3, avr: 3, avril: 3, april: 3,
  may: 4, mai: 4,
  jun: 5, juin: 5, june: 5,
  jul: 6, juil: 6, juillet: 6, july: 6,
  aug: 7, aou: 7, aout: 7, august: 7,
  sep: 8, sept: 8, septembre: 8, september: 8,
  oct: 9, octobre: 9, october: 9,
  nov: 10, novembre: 10, november: 10,
  dec: 11, decembre: 11, december: 11
};

function stripAccents(value) {
  return String(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

// Analyse une date d'article Serper : ISO, absolue FR/EN
// (« 9 octobre 2026 », « Oct 9, 2026 », « 09/10/2026 ») ou relative
// (« il y a 2 jours », « 3 hours ago », « hier »). Retourne un Date ou null.
// Une date non analysable vaut rejet : on ne publie pas ce qu'on ne peut
// pas dater.
export function parseArticleDate(value, now = new Date()) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const text = stripAccents(raw).toLowerCase().replace(/\s+/g, " ");

  if (/^(aujourd'?hui|today|a l'instant|just now)$/.test(text)) {
    return new Date(now.getTime());
  }
  if (/^(hier|yesterday)$/.test(text)) {
    return new Date(now.getTime() - DAY_MS);
  }

  const relative = text.match(
    /(?:il y a\s*)?(\d+)\s*(minute|heure|hour|jour|day|semaine|week|mois|month|an|annee|year)s?(?:\s*ago)?/
  );
  if (relative && (text.includes("il y a") || text.includes("ago"))) {
    const amount = Number(relative[1]);
    const unit = relative[2];
    const unitMs = {
      minute: 60000,
      heure: 3600000, hour: 3600000,
      jour: DAY_MS, day: DAY_MS,
      semaine: 7 * DAY_MS, week: 7 * DAY_MS,
      mois: 30 * DAY_MS, month: 30 * DAY_MS,
      an: 365 * DAY_MS, annee: 365 * DAY_MS, year: 365 * DAY_MS
    }[unit];
    if (unitMs) return new Date(now.getTime() - amount * unitMs);
  }

  // ISO ou format reconnu par Date, mais seulement si une année est présente
  // (sinon Date invente l'année courante, ce qui fausserait la fraîcheur).
  if (/\d{4}/.test(raw)) {
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }

  // « 9 octobre 2026 » / « 9 oct. 2026 »
  let match = text.match(/(\d{1,2})(?:er)?\s+([a-z]+)\.?\s+(\d{4})/);
  if (match && MONTHS[match[2]] !== undefined) {
    return new Date(Date.UTC(Number(match[3]), MONTHS[match[2]], Number(match[1])));
  }
  // « Oct 9, 2026 » / « October 9 2026 »
  match = text.match(/([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})/);
  if (match && MONTHS[match[1]] !== undefined) {
    return new Date(Date.UTC(Number(match[3]), MONTHS[match[1]], Number(match[2])));
  }
  // « 09/10/2026 » lu en jour/mois/année (convention francophone).
  match = text.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (match) {
    const day = Number(match[1]);
    const month = Number(match[2]) - 1;
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31) {
      return new Date(Date.UTC(Number(match[3]), month, day));
    }
  }
  return null;
}

export function normalizeTitle(value) {
  return stripAccents(String(value || ""))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeUrl(value) {
  try {
    const url = new URL(String(value || "").trim());
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_)/i.test(key)) url.searchParams.delete(key);
    }
    url.hash = "";
    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return String(value || "").trim().toLowerCase();
  }
}

// Paramètre Serper tbs : qdr:w pour 7 jours, plage explicite pour 14 jours
// (qdr:m couvrirait un mois, trop large pour le repli honnête décidé).
export function serperTbs(now, windowDays) {
  if (windowDays <= FRESH_WINDOW_DAYS) return "qdr:w";
  const fmt = (date) =>
    `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()}`;
  const from = new Date(now.getTime() - windowDays * DAY_MS);
  return `cdr:1,cd_min:${fmt(from)},cd_max:${fmt(now)}`;
}

// Sélectionne les articles publiables : datés, dans la fenêtre, non recyclés
// (titres/URL des derniers numéros exclus), dédoublonnés, triés du plus
// récent au plus ancien. Chaque article retenu porte publishedAt (Date) et
// ageDays.
export function selectFreshArticles(articles, options = {}) {
  const now = options.now || new Date();
  const maxAgeDays = options.maxAgeDays ?? FRESH_WINDOW_DAYS;
  const limit = options.limit ?? 12;
  const excludedTitles = new Set(options.excludedTitles || []);
  const excludedUrls = new Set(options.excludedUrls || []);
  const seenTitles = new Set();
  const seenUrls = new Set();
  const selected = [];

  for (const article of Array.isArray(articles) ? articles : []) {
    const title = String(article?.title || "").trim();
    const link = String(article?.link || article?.url || "").trim();
    if (!title || !link) continue;
    const publishedAt = parseArticleDate(article.date, now);
    if (!publishedAt) continue;
    const ageMs = now.getTime() - publishedAt.getTime();
    // Tolérance d'un jour pour les fuseaux et les dates du jour même.
    if (ageMs < -DAY_MS || ageMs > (maxAgeDays + 1) * DAY_MS) continue;
    const titleKey = normalizeTitle(title);
    const urlKey = normalizeUrl(link);
    if (excludedTitles.has(titleKey) || excludedUrls.has(urlKey)) continue;
    if (seenTitles.has(titleKey) || seenUrls.has(urlKey)) continue;
    seenTitles.add(titleKey);
    seenUrls.add(urlKey);
    selected.push({
      title,
      link,
      source: String(article.source || "Source non précisée").trim(),
      snippet: String(article.snippet || "").trim(),
      publishedAt,
      ageDays: Math.max(0, Math.floor(ageMs / DAY_MS))
    });
  }

  // Presse togolaise d'abord (décision Cap, 18 déc. 2026) : les organes
  // togolais passent avant les sources régionales/internationales, qui ne
  // complètent qu'en appoint. À groupe égal, plus récent d'abord.
  const priorityDomains = options.priorityDomains || [];
  const isPriority = (article) =>
    priorityDomains.some((domain) => {
      try {
        return new URL(article.link).hostname.endsWith(domain);
      } catch {
        return false;
      }
    });
  selected.sort((a, b) => {
    const group = Number(isPriority(b)) - Number(isPriority(a));
    return group !== 0 ? group : b.publishedAt - a.publishedAt;
  });
  return selected.slice(0, limit);
}

// Croisement des informations (décision Cap, 18 déc. 2026) : la presse
// officielle/institutionnelle et la presse d'opposition (Le Correcteur,
// lecorrecteur.tg, hebdomadaire privé togolais) sont interrogées à la même
// priorité ; l'étiquette d'angle accompagne chaque source dans le prompt
// pour que la rédaction présente les deux angles sans prendre parti.
export const OFFICIAL_PRESS_DOMAINS = [
  "togopresse.tg",
  "republicoftogo.com",
  "gouv.tg",
  "otr.tg"
];
export const OPPOSITION_PRESS_DOMAINS = ["lecorrecteur.tg"];
const TOGOLESE_INDEPENDENT_DOMAINS = [
  "togofirst.com",
  "icilome.com",
  "afreepress.tg"
];

export function sourceAngleLabel(link) {
  let hostname = "";
  try {
    hostname = new URL(link).hostname.toLowerCase();
  } catch {
    return "source régionale/internationale (appoint)";
  }
  const matches = (domains) =>
    domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  if (matches(OPPOSITION_PRESS_DOMAINS)) return "presse togolaise d'opposition";
  if (matches(OFFICIAL_PRESS_DOMAINS)) return "presse officielle/institutionnelle togolaise";
  if (matches(TOGOLESE_INDEPENDENT_DOMAINS)) return "presse togolaise";
  return "source régionale/internationale (appoint)";
}

export function formatSourceDate(date) {
  return new Intl.DateTimeFormat("fr-FR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Africa/Lome"
  }).format(date);
}

// Contrôle automatique avant envoi : le HTML final doit porter, pour chaque
// source retenue, son lien et sa date formatée ; toutes les sources doivent
// être dans la fenêtre annoncée ; aucune salutation technique ne doit
// subsister. Retourne la liste des problèmes (vide = porte franchie).
export function validateNewsletterHtml(html, sources, options = {}) {
  const now = options.now || new Date();
  const maxAgeDays = options.maxAgeDays ?? FRESH_WINDOW_DAYS;
  const problems = [];
  const content = String(html || "");

  if (/bonjour\s+(<[^>]+>\s*)?(administrateur|admin|administrator)\b/i.test(content)) {
    problems.push("Salutation technique « Bonjour Administrateur » présente.");
  }
  for (const source of sources || []) {
    const ageMs = now.getTime() - source.publishedAt.getTime();
    if (ageMs > (maxAgeDays + 1) * DAY_MS) {
      problems.push(`Source trop ancienne (${source.ageDays} j) : ${source.title}`);
    }
    if (!content.includes(source.link)) {
      problems.push(`Lien source absent du HTML : ${source.title}`);
    }
    if (!content.includes(formatSourceDate(source.publishedAt))) {
      problems.push(`Date source absente du HTML : ${source.title}`);
    }
  }
  return problems;
}

const GENERIC_FIRST_NAMES = new Set([
  "administrateur", "admin", "administrator", "abonne", "cher abonne",
  "utilisateur", "user", "test", "orionexa", "n/a", "na", "inconnu",
  "monsieur", "madame", "client", "newsletter"
]);

// Salutation abonné : « Bonjour Prénom, » si le prénom est un vrai prénom,
// sinon « Bonjour, ». Ne produit jamais « Bonjour Administrateur » ni
// « Bonjour Cher abonné », même si la base contient ces valeurs techniques.
export function greetingHtml(subscriber, escapeHtml) {
  const firstName = String(subscriber?.prenom || "").trim();
  const usable =
    firstName.length >= 2 &&
    firstName.length <= 40 &&
    !firstName.includes("@") &&
    !/^\d+$/.test(firstName) &&
    !GENERIC_FIRST_NAMES.has(stripAccents(firstName).toLowerCase());
  return usable
    ? `Bonjour <strong>${escapeHtml(firstName)}</strong>,`
    : "Bonjour,";
}
