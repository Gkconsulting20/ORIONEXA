import { CHAT_SYSTEM_PROMPT, NEWSLETTER_SYSTEM_PROMPT } from "./prompts.mjs";
import { mergeNewsletterIndexes } from "./newsletter-index.mjs";
import {
  ANTI_RECYCLE_ISSUES,
  FALLBACK_WINDOW_DAYS,
  FRESH_WINDOW_DAYS,
  MIN_FRESH_SOURCES,
  formatSourceDate,
  greetingHtml,
  normalizeTitle,
  normalizeUrl,
  selectFreshArticles,
  sourceAngleLabel,
  serperTbs,
  validateNewsletterHtml
} from "./newsletter-quality.mjs";

// Modèles Workers AI pour le chatbot (ordre de préférence).
// Le modèle Qwen3-30B a été retiré par Cloudflare le 2026-11-20, ce qui a
// cassé le chatbot du jour au lendemain : on garde donc un modèle de
// secours, essayé automatiquement si le premier ne répond pas.
const AI_MODELS = [
  "@cf/meta/llama-3.1-8b-instruct",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
];
const SESSION_COOKIE = "orionexa_admin";
const SESSION_LIFETIME_SECONDS = 8 * 60 * 60;
const encoder = new TextEncoder();

const protectedRoutes = new Set([
  "POST /api/newsletters/generate",
  "POST /api/newsletters/send",
  "GET /api/newsletters/test-email",
  "GET /api/admin/debug-brevo"
]);

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

function requireDatabase(env) {
  if (!env.DB) throw new Error("Cloudflare D1 binding DB is missing.");
  return env.DB;
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function isEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(value) {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

async function sessionKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function createSession(secret) {
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({ exp: Date.now() + SESSION_LIFETIME_SECONDS * 1000 })
    )
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    await sessionKey(secret),
    encoder.encode(payload)
  );
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

async function isAuthenticated(request, secret) {
  if (!secret) return false;
  const cookieHeader = request.headers.get("Cookie") || "";
  const cookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (!cookie) return false;

  const token = cookie.slice(SESSION_COOKIE.length + 1);
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return false;

  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await sessionKey(secret),
      fromBase64Url(signature),
      encoder.encode(payload)
    );
    if (!valid) return false;
    const session = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return Number.isFinite(session.exp) && session.exp > Date.now();
  } catch {
    return false;
  }
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
}

async function adminLogin(request, env) {
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    return json(
      {
        success: false,
        message: "Les secrets admin Cloudflare ne sont pas configurés."
      },
      503
    );
  }

  const body = await readJson(request);
  if (typeof body?.password !== "string") {
    return json({ success: false, message: "Mot de passe incorrect" }, 400);
  }

  const [expected, supplied] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(env.ADMIN_PASSWORD)),
    crypto.subtle.digest("SHA-256", encoder.encode(body.password))
  ]);
  const expectedBytes = new Uint8Array(expected);
  const suppliedBytes = new Uint8Array(supplied);
  let difference = 0;
  for (let i = 0; i < expectedBytes.length; i += 1) {
    difference |= expectedBytes[i] ^ suppliedBytes[i];
  }

  if (difference !== 0) {
    return json({ success: false, message: "Mot de passe incorrect" }, 401);
  }

  const token = await createSession(env.SESSION_SECRET);
  return json(
    { success: true },
    200,
    {
      "Set-Cookie": `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_LIFETIME_SECONDS}`
    }
  );
}

async function fetchAsset(request, env, path) {
  const url = new URL(path, request.url);
  return env.ASSETS.fetch(new Request(url, { method: "GET" }));
}

async function getStaticNewsletterIndex(request, env) {
  const response = await fetchAsset(request, env, "/data/newsletters/index.json");
  if (!response.ok) return [];
  const index = await response.json();
  return Array.isArray(index) ? index : [];
}

function fromDatabaseNewsletter(row) {
  return {
    issue: row.issue,
    subject: row.subject,
    date: row.date,
    createdAt: row.created_at,
    filePath: `newsletter-${row.issue}.html`,
    status: row.status,
    sentCount: row.sent_count
  };
}

async function listNewsletters(request, env) {
  const db = requireDatabase(env);
  const [staticIndex, generatedResult] = await Promise.all([
    getStaticNewsletterIndex(request, env),
    db
      .prepare(
        "SELECT issue, subject, date, created_at, status, sent_count FROM generated_newsletters"
      )
      .all()
  ]);

  const newsletters = mergeNewsletterIndexes(
    staticIndex, (generatedResult.results || []).map(fromDatabaseNewsletter)
  );

  return json({ success: true, newsletters });
}

async function getNewsletter(request, env, issue) {
  if (!/^\d{1,6}$/.test(issue)) return null;
  const db = requireDatabase(env);
  const row = await db
    .prepare("SELECT html_content FROM generated_newsletters WHERE issue = ?")
    .bind(Number(issue))
    .first();

  if (row?.html_content) {
    return new Response(row.html_content, {
      headers: { "Content-Type": "text/html; charset=utf-8" }
    });
  }

  const assetResponse = await fetchAsset(
    request,
    env,
    `/data/newsletters/newsletter-${issue}.html`
  );
  return assetResponse.ok ? assetResponse : null;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function cleanGeneratedHtml(value) {
  return String(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<(iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(['"]).*?\1/gi, "")
    .replace(/javascript\s*:/gi, "");
}

// Requêtes ciblées par source fiable + requêtes générales de complément.
// Le filtre de date Serper (tbs) est indispensable : sans lui, Google News
// renvoie ses résultats les plus pertinents, pas les plus récents — c'est
// ce qui a produit la n° 9 remplie d'informations de juin à octobre 2026.
// Presse togolaise = source principale (décision Cap, 18 déc. 2026) : ce
// sont ses publications qui sont les plus actuelles. Les sources régionales
// et internationales ne complètent qu'en appoint. Domaines vérifiés un par
// un le 18 déc. 2026 (organes réels, publications récentes) : Togo Presse
// (quotidien national, EDITOGO), Le Correcteur (hebdomadaire privé
// d'opposition), Togo First, République Togolaise (portail d'information),
// Ici Lomé, AfreePress (agence de presse), gouv.tg (portail gouvernemental)
// et OTR (Office Togolais des Recettes). « Journal du Togo » a été retiré
// le même jour : cet organe n'existe pas (correction de Cap).
// Croisement (décision Cap, 18 déc. 2026) : presse officielle et presse
// d'opposition (Le Correcteur) à la même priorité, pour croiser les
// informations ; voir sourceAngleLabel et le prompt de rédaction.
const TOGOLESE_PRESS_DOMAINS = [
  "togopresse.tg",
  "lecorrecteur.tg",
  "togofirst.com",
  "republicoftogo.com",
  "icilome.com",
  "afreepress.tg",
  "gouv.tg",
  "otr.tg"
];
const NEWS_QUERIES = [
  "Togo économie site:togopresse.tg",
  "Togo économie site:lecorrecteur.tg",
  "Togo économie site:togofirst.com",
  "Togo économie site:republicoftogo.com",
  "Togo économie site:icilome.com",
  "Togo économie site:afreepress.tg",
  "Togo économie site:gouv.tg",
  "fiscalité Togo site:otr.tg",
  "Togo économie actualité presse togolaise",
  "fiscalité entreprise Togo",
  // Appoint régional seulement.
  "Togo site:agenceecofin.com",
  "BCEAO UEMOA site:bceao.int",
  "CEDEAO commerce site:ecowas.int",
  "CEDEAO commerce Afrique de l'Ouest"
];

async function fetchNewsWindow(apiKey, now, windowDays) {
  if (!apiKey) {
    throw new Error(
      "La clé SERPER_API_KEY doit être configurée pour générer une newsletter fondée sur des actualités récentes."
    );
  }

  const articles = [];
  for (const query of NEWS_QUERIES) {
    const response = await fetch("https://google.serper.dev/news", {
      method: "POST",
      headers: {
        "X-API-KEY": apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        q: query,
        gl: "tg",
        hl: "fr",
        num: 10,
        tbs: serperTbs(now, windowDays)
      })
    });
    if (!response.ok) {
      throw new Error(`La recherche d’actualités a échoué (${response.status}).`);
    }
    const result = await response.json();
    articles.push(...(Array.isArray(result.news) ? result.news : []));
  }
  return articles;
}

// Anti-recyclage : titres et URL des sources des derniers numéros, pour ne
// jamais republier la même information semaine après semaine. La table est
// créée si besoin (même patron que newsletter_runs) ; pour les numéros
// antérieurs à cette table, on récupère au moins les liens présents dans
// leur HTML stocké.
async function loadRecycledSources(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS newsletter_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue INTEGER NOT NULL,
        title TEXT NOT NULL,
        normalized_title TEXT NOT NULL,
        url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        source TEXT,
        published_at TEXT,
        used_at TEXT NOT NULL
      )`
    )
    .run();

  const excludedTitles = new Set();
  const excludedUrls = new Set();
  const stored = await db
    .prepare(
      `SELECT normalized_title, normalized_url FROM newsletter_sources
       WHERE issue > (SELECT COALESCE(MAX(issue), 0) FROM newsletter_sources) - ?`
    )
    .bind(ANTI_RECYCLE_ISSUES)
    .all();
  for (const row of stored.results || []) {
    if (row.normalized_title) excludedTitles.add(row.normalized_title);
    if (row.normalized_url) excludedUrls.add(row.normalized_url);
  }

  const previous = await db
    .prepare(
      "SELECT html_content FROM generated_newsletters ORDER BY issue DESC LIMIT ?"
    )
    .bind(ANTI_RECYCLE_ISSUES)
    .all();
  for (const row of previous.results || []) {
    for (const match of String(row.html_content || "").matchAll(/href="(https?:[^"]+)"/gi)) {
      excludedUrls.add(normalizeUrl(match[1]));
    }
  }
  return { excludedTitles, excludedUrls };
}

async function storeUsedSources(db, issue, sources, usedAt) {
  for (const source of sources) {
    await db
      .prepare(
        `INSERT INTO newsletter_sources
          (issue, title, normalized_title, url, normalized_url, source, published_at, used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        issue,
        source.title,
        normalizeTitle(source.title),
        source.link,
        normalizeUrl(source.link),
        source.source,
        source.publishedAt.toISOString(),
        usedAt
      )
      .run();
  }
}

function newsletterDate(date = new Date()) {
  return new Intl.DateTimeFormat("fr-FR", {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "Africa/Lome"
  }).format(date);
}

function weekNumber(date = new Date()) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((date.getTime() - start.getTime()) / (7 * 24 * 60 * 60 * 1000));
}

// Section sources déterministe, ajoutée par le code (pas par le modèle) :
// chaque information publiée est ainsi datée, sourcée et liée, et le
// contrôle qualité peut vérifier liens et dates dans le HTML final.
function sourcesSectionHtml(sources) {
  if (!sources.length) return "";
  const items = sources
    .map(
      (source) =>
        `<li><a href="${escapeHtml(source.link)}">${escapeHtml(source.title)}</a> — ${escapeHtml(source.source)}, ${escapeHtml(formatSourceDate(source.publishedAt))}</li>`
    )
    .join("");
  return `<h2>Sources</h2><ul>${items}</ul>`;
}

function newsletterHtml(issue, content, date, subtitle = "Actualité Économique Hebdomadaire") {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Newsletter Orionexa N°${issue}</title>
  <style>
    body{font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif;line-height:1.6;color:#333;max-width:700px;margin:0 auto;padding:20px}
    .header{background:linear-gradient(135deg,#1a252f 0%,#2c3e50 100%);color:#fff;padding:30px;text-align:center;border-radius:10px 10px 0 0}
    .header h1{margin:0;font-size:28px}.header .issue{color:#3498db;font-size:16px;margin-top:10px}
    .header .date{color:#bdc3c7;font-size:14px;margin-top:5px}.content{background:#fff;padding:30px;border:1px solid #e8e8e8}
    h2{color:#2c3e50;border-bottom:2px solid #3498db;padding-bottom:10px;margin-top:25px}h3{color:#3498db}
    ul{padding-left:20px}li{margin-bottom:10px}.footer{background:#f8f9fa;padding:20px;text-align:center;border-radius:0 0 10px 10px;font-size:14px;color:#666}
  </style>
</head>
<body>
  <div class="header"><h1>Newsletter Orionexa</h1><div class="issue">N°${issue} - ${escapeHtml(subtitle)}</div><div class="date">${escapeHtml(date)}</div></div>
  <div class="content">${cleanGeneratedHtml(content)}</div>
  <div class="footer"><p><strong>Orionexa</strong> - La gestion moderne, sans limites.</p><p>Comptabilité • Fiscalité • Digitalisation • Formation</p><p><a href="https://orionexa.net">www.orionexa.net</a> | admin@orionexa.net</p><p style="font-size:12px;color:#999">Pour vous désinscrire, contactez admin@orionexa.net</p></div>
</body>
</html>`;
}

export async function generateNewsletter(request, env, options = {}) {
  const db = requireDatabase(env);
  if (!env.AI) throw new Error("Le binding Workers AI n’est pas configuré.");

  const [staticIndex, latestRow] = await Promise.all([
    getStaticNewsletterIndex(request, env),
    db.prepare("SELECT MAX(issue) AS issue FROM generated_newsletters").first()
  ]);
  const highestStaticIssue = staticIndex.reduce(
    (max, item) => Math.max(max, Number(item.issue) || 0),
    0
  );
  const issue = Math.max(highestStaticIssue, Number(latestRow?.issue) || 0) + 1;
  const now = options.now || new Date();
  const date = newsletterDate(now);
  const year = now.getFullYear();

  // Porte qualité fraîcheur (décision Cap, 18 déc. 2026) :
  // 1. fenêtre 7 jours ; 2. si moins de 5 sources fraîches vérifiées,
  // repli explicite à 14 jours avec mention honnête ; 3. si toujours
  // moins de 5, numéro de conseils pratiques sans prétention d'actualité
  // plutôt qu'une fausse fraîcheur recyclée.
  const recycled = await loadRecycledSources(db);
  let windowDays = FRESH_WINDOW_DAYS;
  let sources = selectFreshArticles(
    await fetchNewsWindow(env.SERPER_API_KEY, now, windowDays),
    { now, maxAgeDays: windowDays, priorityDomains: TOGOLESE_PRESS_DOMAINS, ...recycled }
  );
  if (sources.length < MIN_FRESH_SOURCES) {
    windowDays = FALLBACK_WINDOW_DAYS;
    sources = selectFreshArticles(
      await fetchNewsWindow(env.SERPER_API_KEY, now, windowDays),
      { now, maxAgeDays: windowDays, priorityDomains: TOGOLESE_PRESS_DOMAINS, ...recycled }
    );
  }
  const mode =
    sources.length >= MIN_FRESH_SOURCES
      ? windowDays === FRESH_WINDOW_DAYS
        ? "actualite"
        : "actualite-14j"
      : "conseils";
  if (mode === "conseils") sources = [];

  let prompt;
  let subject;
  let subtitle;
  if (mode === "conseils") {
    subject = `Newsletter Orionexa N°${issue} - Conseils pratiques`;
    subtitle = "Conseils pratiques pour votre entreprise";
    prompt = `Génère la Newsletter Orionexa N°${issue} pour la semaine ${weekNumber(now)} de ${year}.

CONTEXTE : l'actualité économique vérifiée de la semaine est insuffisante. Ce numéro est donc un numéro de CONSEILS PRATIQUES, sans aucune prétention d'actualité : ne présente aucun fait comme récent, n'invente ni chiffre, ni échéance, ni mesure fiscale.

Rédige en HTML avec h2, h3, p, ul, li et strong :
1. Éditorial (2-3 phrases, annoncer honnêtement un numéro de conseils)
2. Bien tenir sa comptabilité au quotidien (3-4 conseils concrets)
3. Trésorerie et facturation (2-3 conseils concrets)
4. Focus fiscal et comptable (rappels généraux sans inventer d'échéance)
5. Conseil pratique de la semaine

Ton professionnel et accessible. N'inclus pas de document HTML complet ni de balises script.`;
  } else {
    subject = `Newsletter Orionexa N°${issue} - Actualité Économique`;
    subtitle = "Actualité Économique Hebdomadaire";
    const period =
      mode === "actualite"
        ? "des 7 derniers jours"
        : "des 14 derniers jours (semaine creuse en actualité vérifiée : mentionne honnêtement cette période dans l'éditorial, ne dis pas « cette semaine »)";
    const newsContext = sources
      .map(
        (item, index) =>
          `${index + 1}. ${item.title}\n   Source: ${item.source} (${sourceAngleLabel(item.link)})\n   Date: ${formatSourceDate(item.publishedAt)}\n   Lien: ${item.link}\n   Résumé: ${item.snippet}`
      )
      .join("\n\n");
    prompt = `Génère la Newsletter Orionexa N°${issue} pour la semaine ${weekNumber(now)} de ${year}.

ACTUALITÉS VÉRIFIÉES ${period} (utilise uniquement ces informations, n'invente aucun chiffre ni fait, ne reprends aucune information absente de cette liste) :
${newsContext}

Rédige en HTML avec h2, h3, p, ul, li et strong :
1. Éditorial (2-3 phrases)
2. Actualités économiques du Togo (points tirés des sources ci-dessus)
3. Actualités de la CEDEAO (points tirés des sources ci-dessus, si elles le permettent)
4. Focus fiscal et comptable (rappels et conseils sans inventer d'échéance)
5. Conseil pratique de la semaine
6. Chiffre clé uniquement si une statistique vérifiable apparaît dans les sources ci-dessus, avec sa source et sa date ; sinon, omets cette rubrique.

CROISEMENT DES INFORMATIONS : les sources ci-dessus mélangent presse officielle/institutionnelle togolaise et presse togolaise d'opposition (Le Correcteur), l'angle de chaque source est indiqué entre parenthèses après son nom. Quand un même sujet est couvert à la fois par la presse officielle et par Le Correcteur, présente les deux angles dans le même point : ce que rapporte la source officielle et ce que rapporte Le Correcteur, chaque affirmation attribuée à sa source avec sa date, sans prendre parti et sans trancher entre elles. Faits vérifiés seulement : distingue le fait établi de l'accusation, de l'opinion et de la revendication, et attribue toujours ces dernières à leur auteur (« selon Le Correcteur », « d'après Togo Presse »). Si les chiffres ou les versions divergent entre sources, présente les deux avec leurs sources au lieu d'en choisir une. Un sujet couvert par une seule source, officielle ou d'opposition, est présenté comme rapporté par cette source, jamais comme un fait établi sans attribution.

Chaque point d'actualité se termine par la source et la date entre parenthèses, par exemple (Togo First, 16 décembre 2026) ; un point croisé cite les deux sources avec leurs dates. Ton professionnel et accessible. N'inclus pas de document HTML complet ni de balises script.`;
  }

  const rawContent = await askCloudflareAI(
    env,
    [
      { role: "system", content: NEWSLETTER_SYSTEM_PROMPT },
      { role: "user", content: prompt }
    ],
    2500
  );

  const content =
    String(rawContent)
      .replace(/```html\n?/gi, "")
      .replace(/```\n?/g, "")
      .replace(/<!DOCTYPE html>[\s\S]*?<body>/gi, "")
      .replace(/<\/body>[\s\S]*?<\/html>/gi, "")
      .trim() + sourcesSectionHtml(sources);
  const createdAt = now.toISOString();
  const html = newsletterHtml(issue, content, date, subtitle);

  // Contrôle automatique avant stockage/envoi : liens et dates des sources
  // présents, aucune source hors fenêtre, aucune salutation technique.
  const problems = validateNewsletterHtml(html, sources, {
    now,
    maxAgeDays: windowDays
  });
  if (problems.length) {
    throw new Error(
      `Contrôle qualité newsletter refusé : ${problems.join(" ; ")}`
    );
  }

  const result = {
    issue,
    subject,
    date,
    createdAt,
    filePath: `newsletter-${issue}.html`,
    status: "generated",
    sentCount: 0,
    mode,
    windowDays,
    sources: sources.map((source) => ({
      title: source.title,
      source: source.source,
      link: source.link,
      publishedAt: source.publishedAt.toISOString(),
      ageDays: source.ageDays
    }))
  };

  // Essai de génération : aucun stockage, aucun envoi.
  if (options.dryRun) return { ...result, html };

  await db
    .prepare(
      `INSERT INTO generated_newsletters
        (issue, subject, date, created_at, status, sent_count, html_content)
       VALUES (?, ?, ?, ?, 'generated', 0, ?)`
    )
    .bind(issue, subject, date, createdAt, html)
    .run();
  if (sources.length) await storeUsedSources(db, issue, sources, createdAt);

  return result;
}

// Alerte semaine creuse : le numéro conseils part aux abonnés, mais
// l'administration est prévenue que l'actualité vérifiée manquait.
export async function sendQualityAlert(env, newsletter) {
  if (!env.BREVO_API_KEY) return false;
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      sender: { name: "Orionexa", email: "gkconsulting20@gmail.com" },
      to: [{ email: "admin@orionexa.net", name: "Orionexa" }],
      replyTo: { email: "admin@orionexa.net", name: "Orionexa" },
      subject: `Newsletter N°${newsletter.issue} : semaine creuse, numéro conseils envoyé`,
      htmlContent:
        `<p>La newsletter N°${newsletter.issue} est partie en numéro de conseils pratiques : ` +
        `moins de ${MIN_FRESH_SOURCES} informations fraîches vérifiées sur ${FALLBACK_WINDOW_DAYS} jours ` +
        `après filtre de date et anti-recyclage. Aucune vieille information n'a été recyclée.</p>`
    })
  });
  return response.ok;
}

async function getNewsletterForSending(request, env) {
  const db = requireDatabase(env);
  const [staticIndex, generatedResult] = await Promise.all([
    getStaticNewsletterIndex(request, env),
    db
      .prepare(
        "SELECT issue, subject, date, created_at, status, sent_count FROM generated_newsletters"
      )
      .all()
  ]);
  const newsletters = mergeNewsletterIndexes(
    staticIndex, (generatedResult.results || []).map(fromDatabaseNewsletter)
  );

  let newsletter = newsletters[0];
  if (!newsletter) return null;

  const created = new Date(newsletter.createdAt || newsletter.created_at || 0);
  if (!Number.isFinite(created.getTime()) || Date.now() - created.getTime() > 7 * 86400000) {
    newsletter = await generateNewsletter(request, env);
  }

  const detail = await getNewsletter(request, env, String(newsletter.issue));
  return detail
    ? { newsletter, html: await detail.text() }
    : null;
}

async function sendNewsletterEmail(apiKey, subscriber, newsletter, htmlContent) {
  const personalizedHtml = htmlContent.replace(
    '<div class="content">',
    `<div class="content"><p style="margin-bottom:20px;color:#666">${greetingHtml(subscriber, escapeHtml)}</p>`
  );
  const name = [subscriber.prenom, subscriber.nom].filter(Boolean).join(" ");
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify({
      sender: { name: "Orionexa", email: "gkconsulting20@gmail.com" },
      to: [{ email: subscriber.email, name }],
      replyTo: { email: "admin@orionexa.net", name: "Orionexa" },
      subject: newsletter.subject,
      htmlContent: personalizedHtml
    })
  });
  return response.ok;
}

export async function sendLatestNewsletter(request, env) {
  if (!env.BREVO_API_KEY) {
    throw new Error("La clé BREVO_API_KEY doit être configurée dans Cloudflare.");
  }
  const db = requireDatabase(env);
  const delivery = await getNewsletterForSending(request, env);
  if (!delivery) throw new Error("Aucune newsletter disponible.");

  const result = await db
    .prepare(
      "SELECT prenom, nom, email FROM newsletter_subscribers WHERE active = 1 ORDER BY id"
    )
    .all();
  const subscribers = result.results || [];
  if (subscribers.length === 0) {
    return {
      success: true,
      sent: 0,
      sentCount: 0,
      failed: 0,
      message: "Aucun abonné actif."
    };
  }

  let sent = 0;
  let failed = 0;
  for (const subscriber of subscribers) {
    try {
      if (
        await sendNewsletterEmail(
          env.BREVO_API_KEY,
          subscriber,
          delivery.newsletter,
          delivery.html
        )
      ) {
        sent += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }

  const generated = await db
    .prepare("SELECT issue FROM generated_newsletters WHERE issue = ?")
    .bind(Number(delivery.newsletter.issue))
    .first();
  if (generated && sent > 0) {
    await db
      .prepare(
        "UPDATE generated_newsletters SET status = 'sent', sent_count = ?, sent_at = ? WHERE issue = ?"
      )
      .bind(sent, new Date().toISOString(), Number(delivery.newsletter.issue))
      .run();
  }

  return {
    success: sent > 0 || failed === 0,
    newsletter: delivery.newsletter,
    sent,
    sentCount: sent,
    failed
  };
}

async function testEmailConnection(env) {
  if (!env.BREVO_API_KEY) {
    return json(
      { success: false, message: "BREVO_API_KEY n’est pas configurée dans Cloudflare." },
      503
    );
  }
  const response = await fetch("https://api.brevo.com/v3/account", {
    headers: { "api-key": env.BREVO_API_KEY, Accept: "application/json" }
  });
  if (!response.ok) {
    return json({ success: false, message: `Connexion Brevo refusée (${response.status}).` });
  }
  const account = await response.json();
  return json({ success: true, message: `Connected as: ${account.email || "Brevo"}` });
}

// Diagnostic temporaire (admin uniquement) : décrit la clé Brevo stockée
// dans le Worker SANS jamais la révéler (longueur, début, fin, empreinte
// SHA-256). Sert à vérifier que la valeur enregistrée est bien la clé API
// complète, quand Brevo refuse la connexion alors que la clé semble bonne.
async function debugBrevoKey(env) {
  const key = env.BREVO_API_KEY || "";
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(key));
  const fingerprint = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return json({
    success: true,
    configured: Boolean(key),
    length: key.length,
    prefix: key.slice(0, 8),
    suffix: key.slice(-4),
    sha256: fingerprint
  });
}

async function askCloudflareAI(env, messages, maxTokens) {
  if (!env.AI) throw new Error("Le binding Workers AI n’est pas configuré.");
  let lastError = null;
  for (const model of AI_MODELS) {
    try {
      const result = await env.AI.run(model, {
        messages,
        max_tokens: maxTokens,
        temperature: 0.7
      });
      // Le format de réponse varie selon le modèle : texte brut, {response},
      // {result}, ou forme OpenAI {choices:[{message:{content}}]}.
      const answer =
        typeof result === "string"
          ? result
          : result?.response ||
            result?.result ||
            result?.choices?.[0]?.message?.content;
      if (typeof answer === "string" && answer.trim()) {
        return answer.trim();
      }
      lastError = new Error("Workers AI n’a pas retourné de réponse.");
    } catch (error) {
      // Modèle retiré ou indisponible : on essaie le suivant.
      lastError = error;
      console.error(`Workers AI (${model}) a échoué :`, error);
    }
  }
  throw lastError || new Error("Workers AI n’a pas retourné de réponse.");
}

export async function handleApiRequest(request, env) {
  const { pathname } = new URL(request.url);
  const method = request.method.toUpperCase();
  const routeKey = `${method} ${pathname}`;

  if (routeKey === "POST /api/admin/login") return adminLogin(request, env);
  if (routeKey === "POST /api/admin/logout") {
    return json({ success: true }, 200, { "Set-Cookie": clearSessionCookie() });
  }

  // La page newsletter vérifie la session au chargement pour ne pas
  // redemander le mot de passe à chaque visite : sans cette route, le
  // fetch retournait 404 et l'admin devait se reconnecter à chaque fois.
  if (routeKey === "GET /api/admin/session") {
    const authenticated = await isAuthenticated(request, env.SESSION_SECRET);
    if (!authenticated) {
      return json({ success: false, authenticated: false }, 401);
    }
    return json({ success: true, authenticated: true });
  }

  if (
    protectedRoutes.has(routeKey) &&
    !(await isAuthenticated(request, env.SESSION_SECRET))
  ) {
    return json({ success: false, message: "Authentification admin requise." }, 401);
  }

  try {
    if (routeKey === "POST /api/contact") {
      const body = await readJson(request);
      const email = typeof body?.email === "string" ? body.email.trim() : "";
      if (
        !body ||
        typeof body.name !== "string" ||
        !isEmail(email) ||
        typeof body.message !== "string" ||
        !body.message.trim() ||
        body.message.length > 20000
      ) {
        return json({ success: false, message: "Veuillez vérifier les champs du formulaire." }, 400);
      }
      await requireDatabase(env)
        .prepare(
          "INSERT INTO contact_requests (name, email, message, created_at) VALUES (?, ?, ?, ?)"
        )
        .bind(body.name.trim(), email, body.message.trim(), new Date().toISOString())
        .run();
      return json({ success: true, message: "Message reçu avec succès !" });
    }

    if (routeKey === "POST /api/newsletter") {
      const body = await readJson(request);
      const email = typeof body?.email === "string" ? body.email.trim() : "";
      if (!body || !isEmail(email)) {
        return json({ success: false, message: "Veuillez saisir une adresse courriel valide." }, 400);
      }
      const result = await requireDatabase(env)
        .prepare(
          `INSERT OR IGNORE INTO newsletter_subscribers
            (prenom, nom, email, entreprise, secteur, active)
           VALUES (?, ?, ?, ?, ?, 1)`
        )
        .bind(
          typeof body.prenom === "string" ? body.prenom.trim() : null,
          typeof body.nom === "string" ? body.nom.trim() : null,
          email,
          typeof body.entreprise === "string" ? body.entreprise.trim() : null,
          typeof body.secteur === "string" ? body.secteur.trim() : null
        )
        .run();
      if (!result.meta?.changes) {
        return json({
          success: false,
          message: "Cet email est déjà inscrit à notre newsletter."
        });
      }
      return json({
        success: true,
        message: "Merci ! Vous êtes maintenant inscrit à notre newsletter hebdomadaire."
      });
    }

    if (routeKey === "POST /api/devis" || routeKey === "POST /api/rendez-vous") {
      const body = await readJson(request);
      if (!body || JSON.stringify(body).length > 20000) {
        return json({ success: false, message: "Les informations envoyées sont invalides." }, 400);
      }
      const createdAt = new Date().toISOString();
      if (routeKey === "POST /api/devis") {
        await requireDatabase(env)
          .prepare("INSERT INTO quote_requests (payload_json, created_at) VALUES (?, ?)")
          .bind(JSON.stringify(body), createdAt)
          .run();
        return json({
          success: true,
          message: "Demande de devis reçue ! Nous vous contacterons sous 24h."
        });
      }
      await requireDatabase(env)
        .prepare("INSERT INTO appointments (payload_json, created_at) VALUES (?, ?)")
        .bind(JSON.stringify(body), createdAt)
        .run();
      return json({
        success: true,
        message: "Rendez-vous enregistré ! Nous vous confirmerons par email."
      });
    }

    if (routeKey === "GET /api/newsletters") return listNewsletters(request, env);
    if (routeKey === "GET /api/newsletter-subscribers/count") {
      const count = await requireDatabase(env)
        .prepare("SELECT COUNT(*) AS count FROM newsletter_subscribers WHERE active = 1")
        .first();
      return json({ count: Number(count?.count || 0) });
    }

    const newsletterIssue = pathname.match(/^\/api\/newsletters\/(\d+)$/);
    if (method === "GET" && newsletterIssue) {
      const response = await getNewsletter(request, env, newsletterIssue[1]);
      return response || json({ error: "Newsletter not found" }, 404);
    }

    if (routeKey === "POST /api/newsletters/generate") {
      // ?dryRun=1 : essai de génération sans stockage ni envoi (admin).
      const dryRun = new URL(request.url).searchParams.get("dryRun") === "1";
      const newsletter = await generateNewsletter(request, env, { dryRun });
      return json({ success: true, newsletter });
    }
    if (routeKey === "POST /api/newsletters/send") {
      const result = await sendLatestNewsletter(request, env);
      return json(result, result.success ? 200 : 502);
    }
    if (routeKey === "GET /api/newsletters/test-email") {
      return await testEmailConnection(env);
    }
    if (routeKey === "GET /api/admin/debug-brevo") {
      return await debugBrevoKey(env);
    }

    if (routeKey === "POST /api/chat") {
      const body = await readJson(request);
      if (typeof body?.message !== "string" || !body.message.trim()) {
        return json({ error: "Message is required" }, 400);
      }
      const response = await askCloudflareAI(
        env,
        [
          { role: "system", content: CHAT_SYSTEM_PROMPT },
          { role: "user", content: body.message.slice(0, 8000) }
        ],
        300
      );
      return json({ response });
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    console.error("Cloudflare API request failed:", error);
    const message =
      error instanceof Error && error.message
        ? error.message
        : "Une erreur est survenue. Veuillez réessayer.";
    return json({ success: false, message }, 500);
  }
}
