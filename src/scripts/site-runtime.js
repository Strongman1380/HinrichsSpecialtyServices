import { initAnalytics, trackButtonClick, trackEvent } from "./utils/analytics.js";
import { PUBLIC_PAGES, SITE_ORIGIN } from "./site-pages.js";
import cloudflareAnalytics from "./cloudflare-web-analytics.json";

initAnalytics();

const { origin, pathname } = window.location;
const pageFile = pathname === "/" ? "index.html" : pathname.slice(1).replace(/(?:\.html)?$/i, ".html");
if (origin === SITE_ORIGIN && PUBLIC_PAGES.some(({ file, indexable }) =>
  file === pageFile && indexable !== false && file !== "contact.html"
)) {
  const analyticsScript = document.createElement("script");
  analyticsScript.defer = true;
  analyticsScript.src = cloudflareAnalytics.scriptUrl;
  analyticsScript.dataset.cfBeacon = JSON.stringify({ token: cloudflareAnalytics.measurementId });
  document.head.append(analyticsScript);
}

document.querySelectorAll('[data-footer-year]').forEach(year => {
  year.textContent = String(new Date().getFullYear());
});

document.addEventListener("click", (event) => {
  const action = event.target.closest("a, button");
  if (!action) return;
  const label = action.dataset.analytics || action.textContent?.trim().replace(/\s+/g, " ").slice(0, 80);
  if (!label) return;
  if (action.matches(".btn, .panel-cta, .nav-link, .admin-portal-fab, [data-analytics]")) {
    trackButtonClick(label, { destination: action.getAttribute("href") || "button" });
  }
});

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  trackEvent("form_attempt", { form_name: form.id || form.getAttribute("name") || "website_form" });
});

window.addEventListener("hsst:analytics", (event) => {
  if (!event.detail?.name) return;
  trackEvent(event.detail.name, event.detail.params || {});
});
