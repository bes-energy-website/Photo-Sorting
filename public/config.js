// Frontend configuration (public, no secrets).
// apiBase: URL of the Cloudflare Worker, without a trailing slash.
//   - "https://photo-organizer-api.<your-subdomain>.workers.dev"  (default workers.dev URL)
//   - ""  if the Worker is routed on the same domain as this site under /api/*
window.APP_CONFIG = {
  apiBase: "https://photo-organizer-api.YOUR-SUBDOMAIN.workers.dev",
};
