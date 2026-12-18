import {
  handleApiRequest,
  generateNewsletter,
  sendLatestNewsletter,
  sendQualityAlert
} from "./api.mjs";
import { handleOrionGrokProxy } from "./orion-grok-proxy.mjs";

const PAGE_ASSETS = new Map([
  ["/", "/views/index.html"],
  ["/services", "/views/services.html"],
  ["/contact", "/views/contact.html"],
  ["/chatbot", "/views/chatbot.html"],
  ["/abonnement", "/views/abonnement.html"],
  ["/faq", "/views/faq.html"],
  ["/devis", "/views/devis.html"],
  ["/newsletter", "/views/newsletter.html"],
  ["/calculateurs", "/views/calculateurs.html"],
  ["/rendez-vous", "/views/rendez-vous.html"],
  ["/dashboard", "/views/dashboard.html"],
  ["/applications", "/views/applications.html"],
  ["/presentation", "/views/presentation.html"],
  ["/prospectus", "/views/prospectus.html"],
  ["/applications/erp-gk", "/views/erp-gk.html"],
  ["/orionexa-ai", "/views/orionexa-ai.html"],
  ["/manifest.json", "/public/manifest.json"],
  ["/sw.js", "/public/sw.js"]
]);

function disableCaching(response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-cache, no-store, must-revalidate");
  headers.set("Pragma", "no-cache");
  headers.set("Expires", "0");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/orion-grok/") || url.pathname === "/api/orion-grok") {
        return disableCaching(await handleOrionGrokProxy(request, env));
      }
      if (url.pathname.startsWith("/api/")) {
        return disableCaching(await handleApiRequest(request, env));
      }
      const pagePath = PAGE_ASSETS.get(url.pathname.replace(/\/+$/, "") || "/");
      const assetPath = pagePath || url.pathname;
      const assetUrl = new URL(assetPath, request.url);
      const assetRequest = new Request(assetUrl, { method: "GET", headers: request.headers });
      return disableCaching(await env.ASSETS.fetch(assetRequest));
    } catch (error) {
      console.error("Worker request failed:", error);
      return disableCaching(new Response(
        JSON.stringify({ success: false, message: "Une erreur est survenue." }),
        { status: 500, headers: { "Content-Type": "application/json; charset=utf-8" } }
      ));
    }
  },

  // Génération + ENVOI hebdomadaire automatique de la newsletter,
  // chaque vendredi à 07:00 UTC (07:00 à Lomé, sans décalage).
  // Génère le numéro, le stocke en base, puis l'envoie à tous les
  // abonnés actifs — sans relecture humaine (décision Cap, 20 nov. 2026).
  async scheduled(event, env, ctx) {
    ctx.waitUntil((async () => {
      const startedAt = new Date().toISOString();
      // Trace durable de chaque exécution planifiée (table créée si besoin).
      // La console Workers Logs n'est pas consultable par API : cette trace
      // en base est la preuve de ce qui s'est passé chaque vendredi.
      const logRun = async (outcome, details = {}) => {
        try {
          await env.DB.prepare(
            `CREATE TABLE IF NOT EXISTS newsletter_runs (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              started_at TEXT NOT NULL,
              finished_at TEXT NOT NULL,
              outcome TEXT NOT NULL,
              issue INTEGER,
              sent INTEGER,
              failed INTEGER,
              error TEXT
            )`
          ).run();
          await env.DB.prepare(
            `INSERT INTO newsletter_runs
              (started_at, finished_at, outcome, issue, sent, failed, error)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(
              startedAt,
              new Date().toISOString(),
              outcome,
              details.issue ?? null,
              details.sent ?? null,
              details.failed ?? null,
              details.error ? String(details.error).slice(0, 500) : null
            )
            .run();
        } catch (logError) {
          console.error("Impossible de tracer l'exécution planifiée :", logError);
        }
      };
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      try {
        // Garde anti-doublon : ne pas générer 2 numéros la même semaine
        // (par exemple si le déclencheur est rejoué après une erreur).
        const latest = await env.DB.prepare(
          "SELECT MAX(created_at) AS created_at FROM generated_newsletters"
        ).first();
        const last = latest?.created_at ? new Date(latest.created_at).getTime() : 0;
        if (Number.isFinite(last) && Date.now() - last < 6 * 86400000) {
          console.log("Newsletter hebdomadaire déjà générée récemment, génération ignorée.");
          await logRun("skipped");
          return;
        }
        const request = new Request("https://orionexa.net/api/newsletters", { method: "GET" });
        // La génération dépend de services externes (Serper, Workers AI) :
        // une erreur passagère ne doit pas faire rater la newsletter de la
        // semaine — on réessaie 3 fois avant d'abandonner.
        let newsletter = null;
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            newsletter = await generateNewsletter(request, env);
            break;
          } catch (attemptError) {
            lastError = attemptError;
            console.error(`Génération de la newsletter (tentative ${attempt}/3) :`, attemptError);
            if (attempt < 3) await sleep(5000);
          }
        }
        if (!newsletter) throw lastError;
        console.log(
          "Newsletter hebdomadaire générée :",
          newsletter.issue,
          newsletter.subject,
          "mode",
          newsletter.mode
        );
        // Semaine creuse : numéro conseils envoyé, administration alertée.
        if (newsletter.mode === "conseils") {
          try {
            await sendQualityAlert(env, newsletter);
          } catch (alertError) {
            console.error("Échec de l'alerte semaine creuse :", alertError);
          }
        }
        // L'envoi ne doit JAMAIS faire échouer la publication : le numéro
        // est déjà stocké en base à ce stade. Un échec Brevo (clé invalide,
        // réseau, destinataires) est journalisé mais n'interrompt pas
        // l'invocation — sinon un envoi en échec masquerait une génération
        // réussie et fausserait le statut de l'exécution planifiée.
        let sent = 0;
        let failed = 0;
        try {
          const sendResult = await sendLatestNewsletter(request, env);
          sent = sendResult.sent || 0;
          failed = sendResult.failed || 0;
          console.log("Newsletter hebdomadaire envoyée :", sent, "envoyés,", failed, "échecs.");
        } catch (sendError) {
          console.error("Échec de l'envoi de la newsletter (numéro déjà publié) :", sendError);
        }
        await logRun(
          failed > 0 && sent === 0
            ? "sent_failed"
            : newsletter.mode === "conseils"
              ? "sent_conseils"
              : "sent",
          {
          issue: newsletter.issue,
          sent,
          failed
        });
      } catch (error) {
        console.error("Échec de la newsletter hebdomadaire automatique :", error);
        await logRun("failed", { error: error?.message || error });
        throw error;
      }
    })());
  }
};
