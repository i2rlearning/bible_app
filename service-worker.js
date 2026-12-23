"use strict";

/*
 * Application Service Worker
 *
 * Keeps the application shell available when the network is unavailable.
 * Handles same-origin navigation fallbacks and local app assets without using
 * the service-worker cache as the storage source for Bible or personal user data.
 */

const CACHE_PREFIX = "bible-app-shell-";
const RELEASE_ID = "phase6-1-20261223";
const CACHE_NAME = `${CACHE_PREFIX}${RELEASE_ID}`;
const NETWORK_TIMEOUT_MS = 4500;

async function hasVerifiedShell() {
  const cache = await caches.open(CACHE_NAME);
  const marker = await cache.match(`/__shell-release__/${RELEASE_ID}`);
  const complete = await Promise.all(Object.keys(RELEASE_ASSET_HASHES).map(path => cache.match(path)));
  return Boolean(marker && await marker.text() === JSON.stringify(RELEASE_ASSET_HASHES) && complete.every(Boolean));
}

self.addEventListener("message", (event) => {
  if (event.data?.type !== "app-shell-release-check" || !event.ports?.[0]) return;
  event.waitUntil((async () => {
    const verified = await hasVerifiedShell();
    event.ports[0].postMessage({ release: RELEASE_ID, verified });
  })());
});

// Controlled v12 cutover only: preserve unsaved work, close all prior application
// tabs, and open /phase6-1-cutover-20261223.html online. Client counting is an additional check,
// not an atomic guarantee against another tab opening during the transition.
// Remove this handler in the next release; changing RELEASE_ID also disables it.
// Ordinary updates wait for existing clients. Server APIs, database formats, and
// release assets must remain compatible with any still-running older release.
self.addEventListener("message", (event) => {
  if (RELEASE_ID !== "phase6-1-20261223" || event.data?.type !== "app-shell-controlled-v12-cutover" ||
      event.data.release !== RELEASE_ID || !event.source?.id || !event.ports?.[0]) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find(item => item.id === event.source.id);
    const path = client ? new URL(client.url).pathname : "";
    const allowedPage = path === "/phase6-1-cutover-20261223.html";
    const allowed = windows.length === 1 && Boolean(client) && allowedPage &&
      await caches.has(`${CACHE_PREFIX}v12`) && await hasVerifiedShell();
    if (allowed) await self.skipWaiting();
    event.ports[0].postMessage({ accepted: allowed });
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) {
      client.postMessage({ type: "app-shell-active" });
    }
  })());
});

const APP_PAGES = [
  "/index.html",
  "/phase6-1-cutover-20261223.html",
  "/verse.html",
  "/search.html",
  "/study-desk.html",
  "/copyright.html"
];

const SHELL_ASSETS = [
  ...APP_PAGES,
  "/css/anchored-annotations.css",
  "/css/app-conflict-dialog.css",
  "/css/bible-main.css",
  "/css/bible-selector.css",
  "/css/connectivity-status.css",
  "/css/copyright.css",
  "/css/editor.css",
  "/css/index.css",
  "/css/menu-popover.css",
  "/css/menu-scroll.css",
  "/css/menu.css",
  "/css/offline-bible-manager.css",
  "/css/scripture-keywords.css",
  "/css/scripture-reference-popup.css",
  "/css/scripture-styles.css",
  "/css/scripture.css",
  "/css/search.css",
  "/css/study-actions.css",
  "/css/study-desk.css",
  "/css/verse-of-day.css",
  "/js/anchored-annotations.js",
  "/js/app-conflict-dialog.js",
  "/js/app-shell.js",
  "/js/auth.js",
  "/js/bible-data.js",
  "/js/bible-download-manager.js",
  "/js/bible-language.js",
  "/js/bible-offline-db.js",
  "/js/bible-search.js",
  "/js/bible-selector.js",
  "/js/bible-version-visibility.js",
  "/js/connectivity-status.js",
  "/js/copyright-footer.js",
  "/js/copyright-info.js",
  "/js/editor.js",
  "/js/menu.js",
  "/js/misc.js",
  "/js/my_key.js",
  "/js/offline-bible-manager.js",
  "/js/passage-picker.js",
  "/js/scripture-keywords.js",
  "/js/scripture-reference-popup.js",
  "/js/search-keywords.js",
  "/js/search.js",
  "/js/study-actions.js",
  "/js/study-desk.js",
  "/js/ui-fit-controller.js",
  "/js/user-offline-db.js",
  "/js/user-data.js",
  "/js/user-preferences.js",
  "/js/verse-of-day.js",
  "/js/verses.js",
  "/img/favicon.ico",
  "/img/left_stamp_on.png",
  "/img/logo.png",
  "/img/orig_left_stamp.png",
  "/img/orig_right_stamp.png",
  "/img/right_stamp_on.png",
  "/img/scrollbar.png",
  "/img/scrollbarleft.png",
  "/img/scrollpaper.png",
  "/img/wedding-paper.jpg"
];

// The manifest covers application pages and their same-origin JavaScript and CSS.
// Give each release a new RELEASE_ID, update the shell's expected release and the versioned HTML references.
// Add new manifest paths with 64 zeroes, then regenerate every hash in one step:
// node -e 'const f=require("fs"),c=require("crypto"),p="service-worker.js",s=f.readFileSync(p,"utf8");f.writeFileSync(p,s.replace(/(\x27(\/[^\x27]+)\x27: \x27)[0-9a-f]{64}(\x27)/g,(_,a,n,z)=>a+c.createHash("sha256").update(f.readFileSync("."+n,"utf8").replace(/\r\n/g,"\n")).digest("hex")+z))'
// For the v12 cutover, preserve unsaved work and close its application tabs before
// deployment. Open /phase6-1-cutover-20261223.html online before normal use.
const RELEASE_ASSET_HASHES = Object.freeze({
  '/index.html': '546e94b52055ac512302ecd40140e12efcd99998259c5f2983cc60e2e70b4689',
  '/phase6-1-cutover-20261223.html': 'd9777196bc8ee3a4b57b5064a45737fa98e50502e2cb9de0a9dd9e7782502351',
  '/verse.html': 'ae2b3c9bf769d749f0ac1f3469057c52846bd9b464b03d506c254b09ccdfcfae',
  '/search.html': 'e2703ffbb25a2c7555b54c737279ac774690a86b1c1d43eba52d9b52cd973605',
  '/study-desk.html': 'b72cb0ad4846bd1719c4b398328797dc12e19cceb63ad5dac8a6432f4d54effe',
  '/copyright.html': '38dfcd33f1383dcd28a3907c1024dfd29a592eb2b5be710a831bc74caef86243',
  '/css/anchored-annotations.css': 'd457ce9196436dcf4a442cfdf00e59859b6eddce39cf96e3c19c146b006f6c67',
  '/css/app-conflict-dialog.css': '16f2c1ade1c9078ef9504c63d04bab874dd549fdfadcb73458dc9daefb4ea828',
  '/css/bible-main.css': 'a2801eb84d01ef6ca32b2daf3e24aa1f8abc7c46448082fe7e1bc65f24fa2993',
  '/css/bible-selector.css': '49d2a66cf6b37e571eaddf1bde775e0ec2233fd0df0f116285e8237decb8350a',
  '/css/connectivity-status.css': 'c70d919354733daf19207a93338cec644f8d4e6b6158f84a5d20b196722c2d99',
  '/css/copyright.css': '86e8617523368b5918a71d2601a98df75e88339f2f5afffe7cb5083599622f9d',
  '/css/editor.css': '3386b2553648a23fe3c17627647969eef594ff7ef8c00f9ecf23290e0ab671c3',
  '/css/index.css': '8a227053cb8295008a998ddd5e1f55716b9e1a35f377ceb9892ca14e86deef2c',
  '/css/menu-popover.css': 'f975b2f150da82854d723ad5e877bce57600e7d88e0bfb7567de9d63ad28a56f',
  '/css/menu-scroll.css': '8838a799f19e69458e4a040896f2cf54c94fb0033aa0c26d864f1d385d9345e4',
  '/css/menu.css': '7a2eb5e7c3470946129dede47770a19832406742a0a33f656d41b3410389c3de',
  '/css/offline-bible-manager.css': 'eb3821c6553b358af2e3ef9af9fb6245b04cc8aa3d2646d558e495c4c0aef9f4',
  '/css/scripture-keywords.css': '5dbb99d8e665672ea77a706d61ff60dbe7fc3f4c88000088c2cffea4cd9cb41d',
  '/css/scripture-reference-popup.css': '33a122ff3715d7366e40726e9e53b9374dcae4596a6d30b4d90ecec17c4b77a9',
  '/css/scripture-styles.css': '767f325456dfd8fe3e2ba10695c7a40fd4d28d4210714b004fe976e66714c5e7',
  '/css/scripture.css': '35ef6a60bd2e6d57b454d756f0e81c622da018d1f92ce1904d17022f3799360a',
  '/css/search.css': '03d504332273c762f74fd3d9cfd7cd1f6799e144d1458715958fd63e1a293248',
  '/css/study-actions.css': '8960074b610969173754abab207496d1aa22f15319443c40d87ac12e988867b2',
  '/css/study-desk.css': 'd9e025b34fd5f6ea8ca5caa9d9413d18c35cff42e2890532209394a9cb66ac69',
  '/css/verse-of-day.css': 'cb7d8b48f01007b932f59cbb9a7ebd38bbfbe6e15e39f454fb842e7e148339ed',
  '/js/anchored-annotations.js': 'a75fa79f99b99dc243f7f4c1d372980cccc5d98c1745726499407269c15d2cc0',
  '/js/app-conflict-dialog.js': '653000695727540c8ea6450fdb46ddf4aec910cf69aad4b28cab429d233ecbfe',
  '/js/app-shell.js': '642a4a24b550e8424294c48dab69265ca72c76bc77c8be7368cce1b018e6e765',
  '/js/auth.js': '2f9a7e2d136a9d1b061f3855616526031b0a4fbd9afd123a98d6da65ad4d83bb',
  '/js/bible-data.js': '935d702a37b656fb54bb1b1009f39b01eb2e69cb295548df3b2702897aedb96c',
  '/js/bible-download-manager.js': 'a9be41d668683fab0bc577dbcaeb39f7b939bd8a5b327683cbcd5bb3bda8982a',
  '/js/bible-language.js': '2eeb2f6845589d01bfcf822432ffaaccb88279cae0c6deac39f5f60c493f9564',
  '/js/bible-offline-db.js': 'f6e20df0c5ad4a116812f5295f2a804c0ca5e0ca5cc6af0f3d44326fd8fe8f51',
  '/js/bible-search.js': '0eca9cc1b9f948e6fb4bafc455984c39031c53a3670f3b70bb4a6ba40b905ab6',
  '/js/bible-selector.js': '0d63ddb47f3abe75a2f3272f31135a14984c6bb9b767b365ea9d8affa24679b6',
  '/js/bible-version-visibility.js': '4e7bf59bee55088defc8ea449d0ebdffd33af1d22874a56b5eecb2fe1e245a61',
  '/js/connectivity-status.js': 'ad5b201b69ef82107168efd7c4f3c91fd55b694b49d24ecd4a456b459e8781cc',
  '/js/copyright-footer.js': 'a77e3a5932c80703de2ae8e69086091f2d3889cd0ad1cad2c4b2931fd4297eae',
  '/js/copyright-info.js': '9989981315a409134193c7c133470b1ad559ee754481edbfb634922380520638',
  '/js/editor.js': '43537eebb7cc55070a643ce2c1f857994d7c39fad39c625d21487483059867f9',
  '/js/menu.js': '46c7f2a6f20cf373dc6f72b09affa07a1a9a3a364fc02344a6aa0714d50ddca7',
  '/js/misc.js': 'fe31418d1123b21a856a369f1a63b82585cda8d4207b8d184103b158b532d38d',
  '/js/my_key.js': '87e33839bb74d0fff86f54488c494e2ef4f0cd8823e7430ff63ac915fb73369e',
  '/js/offline-bible-manager.js': 'c87985bda527cbd5745b9dca1e8acc0680b2d5893e077c0de4b7a660b31b682c',
  '/js/passage-picker.js': '9fb499f620250c0b637ae9a3a1d6d5d3fa769b3e9414c870c74d34de6afbc141',
  '/js/scripture-keywords.js': '6b2879ea35d25688d82c757e987bed98dcd51c35fea8078f2ffea9343d41cf92',
  '/js/scripture-reference-popup.js': '50a3c2d461a513a3f010a5d3e8a129aebce0fd725b1ead027b71843d9eab2c10',
  '/js/search-keywords.js': '3f638ec76efafa4b3d2209cdb931d878d0b0ef16781632965caef1b06cc1c761',
  '/js/search.js': 'b062aa83a993144756d664ecab48ab58665d0d4435034e8f79b8d6975795cffe',
  '/js/study-actions.js': '296e30193fbcb9a4afc1a67848badef2b21549eda5caac5226bb8020f54274df',
  '/js/study-desk.js': 'f683c25d4099ee5aed885c1b8dd6b19b7aa0a41d8d8cb2e946228eb05922483d',
  '/js/ui-fit-controller.js': 'f8f0c3775ef2ca4023ad4aec0c5079301acf8a01aa8788adfd3aa57be6e1b31f',
  '/js/user-offline-db.js': '6714357288b727fe48a6cbd0653d169705e1aafe321bb1ad36bfb44137c79167',
  '/js/user-data.js': '88bfc90100c07df78c1880f7b97addd25cec615b7bb7a8b5a9b7a19197afe029',
  '/js/user-preferences.js': '9cdac4c2c1a5df1e4da311c94d0666808eb9b38c8891131488f8d15b24a90269',
  '/js/verse-of-day.js': 'f4b5d665ee4cae4380afec709cbf593b3306cb833688aece1a2dd8bfd783acc3',
  '/js/verses.js': 'f49ea66916f7c26a57ef96c20eeb9cc0950cbec0050b18fa018fb10b9e1e23e2',
});

async function cacheShellAsset(cache, assetUrl) {
  try {
    const response = await fetch(assetUrl, {
      cache: "reload"
    });

    if (response.ok) {
      await cache.put(assetUrl, response);
    }
  } catch (error) {
    console.warn(
      "Could not cache application shell asset:",
      assetUrl,
      error
    );
  }
}

async function installVerifiedShell() {
  const cache = await caches.open(CACHE_NAME);
  const markerKey = `/__shell-release__/${RELEASE_ID}`;
  const expectedMarker = JSON.stringify(RELEASE_ASSET_HASHES);
  const requiredAssets = SHELL_ASSETS.filter(url => APP_PAGES.includes(url) || url.startsWith("/js/") || url.startsWith("/css/"));
  if (requiredAssets.some(url => !(url in RELEASE_ASSET_HASHES))) {
    throw new Error("The release manifest does not cover the required application shell.");
  }
  const verifyAsset = async (url, expected, response) => {
    if (!response || !response.ok) throw new Error(`Could not fetch release asset ${url}.`);
    const bytes = await response.clone().arrayBuffer();
    // Git checkouts can differ only in CRLF versus LF; hash normalized UTF-8 text.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, "\n");
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const actual = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== expected) throw new Error(`Release asset mismatch: ${url}.`);
    return [url, response];
  };
  const existingMarker = await cache.match(markerKey);
  if (existingMarker) {
    if (await existingMarker.text() !== expectedMarker) {
      throw new Error("The shell release identifier has already been used for different assets.");
    }
    await Promise.all(Object.entries(RELEASE_ASSET_HASHES).map(async ([url, expected]) =>
      verifyAsset(url, expected, await cache.match(url))));
    return;
  }

  const assets = await Promise.all(Object.entries(RELEASE_ASSET_HASHES).map(async ([url, expected]) => {
    const response = await fetch(url, { cache: "reload" });
    return verifyAsset(url, expected, response);
  }));
  await Promise.all(assets.map(([url, response]) => cache.put(url, response)));
  await Promise.all(SHELL_ASSETS.filter(url => !(url in RELEASE_ASSET_HASHES)).map(url => cacheShellAsset(cache, url)));
  await cache.put(markerKey, new Response(expectedMarker));
}

self.addEventListener(
  "install",
  (event) => {
    event.waitUntil(
      (async () => {
        await installVerifiedShell();
      })()
    );
  }
);

function isSameOriginNavigation(request, url) {
  return (
    request.mode === "navigate" &&
    url.origin === self.location.origin
  );
}

function getNavigationFallback(pathname) {
  if (pathname === "/" || pathname === "") {
    return "/index.html";
  }

  const normalizedPath =
    pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;

  const matchedPage =
    APP_PAGES.find(
      (pagePath) =>
        normalizedPath === pagePath ||
        normalizedPath.endsWith(pagePath)
    );

  return matchedPage || null;
}

function isShellAsset(url) {
  if (url.origin !== self.location.origin) {
    return false;
  }

  return (
    url.pathname.startsWith("/css/") ||
    url.pathname.startsWith("/js/") ||
    url.pathname.startsWith("/img/")
  );
}

const RELEASE_VERSIONED_SCRIPTS = new Set([
  "/js/app-shell.js",
  "/js/auth.js",
  "/js/editor.js",
  "/js/study-desk.js",
  "/js/user-data.js",
  "/js/user-offline-db.js"
]);

async function verifiedReleaseAsset(path) {
  const cache = await caches.open(CACHE_NAME);
  const response = await cache.match(path);
  return response || new Response("The verified application release is unavailable.", {
    status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" }
  });
}

async function fetchWithTimeout(request) {
  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    NETWORK_TIMEOUT_MS
  );

  try {
    return await fetch(request, {
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function networkFirstNavigation(
  request,
  fallbackPath
) {
  const cache =
    await caches.open(CACHE_NAME);

  try {
    const response =
      await fetchWithTimeout(request);

    if (!response.ok) {
      throw new Error(
        `Navigation request failed with status ${response.status}.`
      );
    }

    if (fallbackPath) {
      await cache.put(
        fallbackPath,
        response.clone()
      );
    }

    return response;
  } catch (error) {
    if (fallbackPath) {
      const cached =
        await cache.match(
          fallbackPath,
          {
            ignoreSearch: true
          }
        );

      if (cached) {
        return cached;
      }
    }

    const home =
      await cache.match(
        "/index.html",
        {
          ignoreSearch: true
        }
      );

    if (home) {
      return home;
    }

    throw error;
  }
}

async function networkFirstShellAsset(request) {
  const cache =
    await caches.open(CACHE_NAME);

  try {
    const response =
      await fetchWithTimeout(request);

    if (!response.ok) {
      throw new Error(
        `Shell asset request failed with status ${response.status}.`
      );
    }

    await cache.put(
      new URL(request.url).pathname,
      response.clone()
    );

    return response;
  } catch (error) {
    const cached =
      await cache.match(
        request,
        {
          ignoreSearch: true
        }
      );

    if (cached) {
      return cached;
    }

    throw error;
  }
}

self.addEventListener(
  "fetch",
  (event) => {
    const request = event.request;

    if (request.method !== "GET") {
      return;
    }

    const url = new URL(request.url);

    if (isSameOriginNavigation(request, url)) {
      const fallbackPath =
        getNavigationFallback(
          url.pathname
        );

      if (fallbackPath) {
        event.respondWith(verifiedReleaseAsset(fallbackPath));
      }

      return;
    }

    if (url.origin === self.location.origin && Object.hasOwn(RELEASE_ASSET_HASHES, url.pathname)) {
      if (RELEASE_VERSIONED_SCRIPTS.has(url.pathname) && url.searchParams.get("v") !== RELEASE_ID) {
        event.respondWith(Promise.resolve(new Response("This application asset belongs to a different release.", {
          status: 409, headers: { "Content-Type": "text/plain; charset=utf-8" }
        })));
      } else {
        event.respondWith(verifiedReleaseAsset(url.pathname));
      }
      return;
    }

    if (isShellAsset(url)) {
      event.respondWith(
        networkFirstShellAsset(request)
      );
    }
  }
);
