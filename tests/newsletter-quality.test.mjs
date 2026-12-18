import test from "node:test";
import assert from "node:assert/strict";
import {
  formatSourceDate,
  greetingHtml,
  normalizeUrl,
  parseArticleDate,
  selectFreshArticles,
  sourceAngleLabel,
  serperTbs,
  validateNewsletterHtml
} from "../cloudflare/newsletter-quality.mjs";

const NOW = new Date("2026-12-18T07:00:00Z");
const escapeHtml = (value) => String(value).replaceAll("<", "&lt;");

test("dates absolues FR/EN et relatives sont analysées", () => {
  assert.equal(
    parseArticleDate("9 octobre 2026", NOW).toISOString(),
    "2026-10-09T00:00:00.000Z"
  );
  assert.equal(
    parseArticleDate("Oct 9, 2026", NOW).toISOString(),
    "2026-10-09T00:00:00.000Z"
  );
  assert.equal(
    parseArticleDate("il y a 2 jours", NOW).toISOString(),
    "2026-12-16T07:00:00.000Z"
  );
  assert.equal(
    parseArticleDate("3 hours ago", NOW).toISOString(),
    "2026-12-18T04:00:00.000Z"
  );
  assert.equal(parseArticleDate("Récente", NOW), null);
  assert.equal(parseArticleDate("", NOW), null);
});

test("les vieilles informations de la n° 9 sont rejetées, les fraîches triées", () => {
  const articles = [
    { title: "Dialogue UE", link: "https://a.example/1", date: "28 juin 2026", source: "Ecofin" },
    { title: "Revenu intermédiaire", link: "https://a.example/2", date: "20 juillet 2026", source: "ANA" },
    { title: "Frais hier", link: "https://a.example/3", date: "il y a 1 jour", source: "Togo First" },
    { title: "Frais aujourd'hui", link: "https://a.example/4", date: "il y a 3 heures", source: "Ecofin" },
    { title: "Sans date", link: "https://a.example/5", date: "Récente", source: "X" }
  ];
  const selected = selectFreshArticles(articles, { now: NOW, maxAgeDays: 7 });
  assert.deepEqual(selected.map((a) => a.title), ["Frais aujourd'hui", "Frais hier"]);
});

test("anti-recyclage : titres et URL des derniers numéros exclus", () => {
  const articles = [
    { title: "Déjà paru", link: "https://a.example/1?utm_source=x", date: "il y a 1 jour" },
    { title: "Nouveau", link: "https://a.example/2", date: "il y a 1 jour" }
  ];
  const selected = selectFreshArticles(articles, {
    now: NOW,
    maxAgeDays: 7,
    excludedUrls: new Set([normalizeUrl("https://a.example/1")])
  });
  assert.deepEqual(selected.map((a) => a.title), ["Nouveau"]);
});

test("presse togolaise prioritaire sur les sources régionales", () => {
  const articles = [
    { title: "Régional frais", link: "https://bceao.int/a", date: "il y a 1 jour" },
    { title: "Le Correcteur", link: "https://lecorrecteur.tg/b", date: "il y a 3 jours" },
    { title: "Togo Presse", link: "https://togopresse.tg/c", date: "il y a 2 jours" }
  ];
  const selected = selectFreshArticles(articles, {
    now: NOW,
    maxAgeDays: 7,
    priorityDomains: ["togopresse.tg", "lecorrecteur.tg"]
  });
  assert.deepEqual(
    selected.map((a) => a.title),
    ["Togo Presse", "Le Correcteur", "Régional frais"]
  );
});

test("tbs Serper : qdr:w à 7 jours, plage explicite à 14 jours", () => {
  assert.equal(serperTbs(NOW, 7), "qdr:w");
  assert.equal(serperTbs(NOW, 14), "cdr:1,cd_min:12/4/2026,cd_max:12/18/2026");
});

test("contrôle HTML : lien, date et salutation vérifiés", () => {
  const sources = selectFreshArticles(
    [{ title: "Frais", link: "https://a.example/1", date: "16 décembre 2026", source: "Togo First" }],
    { now: NOW, maxAgeDays: 7 }
  );
  const good = `<a href="https://a.example/1">Frais</a> — Togo First, ${formatSourceDate(sources[0].publishedAt)}`;
  assert.deepEqual(validateNewsletterHtml(good, sources, { now: NOW }), []);
  assert.ok(validateNewsletterHtml("<p>rien</p>", sources, { now: NOW }).length >= 2);
  assert.ok(
    validateNewsletterHtml(`<p>Bonjour <strong>Administrateur</strong>,</p>${good}`, sources, { now: NOW })
      .some((p) => p.includes("Administrateur"))
  );
});

test("salutation : prénom réel ou Bonjour tout court, jamais Administrateur", () => {
  assert.equal(greetingHtml({ prenom: "Administrateur" }, escapeHtml), "Bonjour,");
  assert.equal(greetingHtml({ prenom: "admin" }, escapeHtml), "Bonjour,");
  assert.equal(greetingHtml({ prenom: "" }, escapeHtml), "Bonjour,");
  assert.equal(greetingHtml({}, escapeHtml), "Bonjour,");
  assert.equal(
    greetingHtml({ prenom: "Afi" }, escapeHtml),
    "Bonjour <strong>Afi</strong>,"
  );
});

test("croisement : angle officiel, opposition, presse togolaise, appoint", () => {
  assert.equal(
    sourceAngleLabel("https://lecorrecteur.tg/post-politique-19-5"),
    "presse togolaise d'opposition"
  );
  assert.equal(
    sourceAngleLabel("https://www.lecorrecteur.tg/post-correction-14-20"),
    "presse togolaise d'opposition"
  );
  assert.equal(
    sourceAngleLabel("https://togopresse.tg/actualite"),
    "presse officielle/institutionnelle togolaise"
  );
  assert.equal(
    sourceAngleLabel("https://togo.gouv.tg/actualites"),
    "presse officielle/institutionnelle togolaise"
  );
  assert.equal(
    sourceAngleLabel("https://www.togofirst.com/fr/economie"),
    "presse togolaise"
  );
  assert.equal(
    sourceAngleLabel("https://www.agenceecofin.com/article"),
    "source régionale/internationale (appoint)"
  );
  assert.equal(
    sourceAngleLabel("pas une url"),
    "source régionale/internationale (appoint)"
  );
});
