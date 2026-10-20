import { Hono } from "hono";

/**
 * PWA assets — manifest + icon. Lets agents tap "Add to Home Screen" on
 * their phone and have the dashboard open like a native app (full-screen,
 * own home-screen icon, brand colors). No service worker yet — install
 * works without one on iOS Safari, and Chrome's "Add to Home Screen" item
 * is always available even without one.
 */
export function createPwaRoute(): Hono {
  const route = new Hono();

  route.get("/manifest.webmanifest", (c) => {
    c.header("Content-Type", "application/manifest+json");
    return c.body(
      JSON.stringify({
        name: "Thretrix whatsappOS",
        short_name: "Thretrix",
        description: "WhatsApp lead concierge dashboard",
        start_url: "/dashboard/dubai-sky-realty",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        theme_color: "#0B4A3A",
        background_color: "#F0F6F3",
        icons: [
          { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
        ],
      }),
    );
  });

  // Inline SVG icon — single source of truth, browsers rasterize at any size.
  route.get("/icon.svg", (c) => {
    c.header("Content-Type", "image/svg+xml");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(BRAND_ICON_SVG);
  });

  // Lightweight PNG-via-SVG fallback for platforms that demand a real PNG
  // (older iOS bookmarks). We serve the same SVG; iOS will still install
  // the bookmark but the home-screen icon will render as the SVG-rasterized
  // version. Replace with proper PNGs when brand assets are finalized.
  route.get("/icon-192.png", (c) => {
    c.header("Content-Type", "image/svg+xml");
    return c.body(BRAND_ICON_SVG);
  });
  route.get("/icon-512.png", (c) => {
    c.header("Content-Type", "image/svg+xml");
    return c.body(BRAND_ICON_SVG);
  });

  // Minimal service worker so Chrome counts the app as installable.
  // We don't cache anything — agents need live data anyway. The fetch
  // handler is required for the install prompt to fire on Chrome/Android.
  route.get("/sw.js", (c) => {
    c.header("Content-Type", "application/javascript");
    c.header("Cache-Control", "no-cache");
    c.header("Service-Worker-Allowed", "/");
    return c.body(SW_SOURCE);
  });

  return route;
}

const SW_SOURCE = `// Thretrix PWA service worker — pass-through, no caching.
// Required by Chrome's install criteria; presence + a fetch handler
// is enough for the browser's install prompt to fire.
self.addEventListener("install", (event) => {
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});
self.addEventListener("fetch", (event) => {
  // Network-first, no cache. Live dashboard, live data.
  event.respondWith(fetch(event.request).catch(() => new Response("offline", { status: 503 })));
});
`;

// Solid forest-green tile with a white "A" — matches the dashboard palette.
// Designed to look good both edge-to-edge (Android maskable) and rounded (iOS).
const BRAND_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="96" fill="#0B4A3A"/>
  <path d="M256 124 L132 388 L188 388 L210 336 L302 336 L324 388 L380 388 Z M226 296 L256 220 L286 296 Z" fill="#FFFFFF"/>
  <circle cx="396" cy="148" r="20" fill="#D4623E"/>
</svg>`;
