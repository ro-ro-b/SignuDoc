import { readFileSync } from "node:fs";

import type { NextConfig } from "next";

// The version this deployment runs, compared with the latest release by
// "Check for updates" in Settings (src/lib/software-update.ts).
const { version } = JSON.parse(readFileSync("./package.json", "utf8")) as {
  version: string;
};

// PDF.js opens the worker and its Node geometry implementation dynamically.
// Include the bindings installed for the build platform in quote-reading routes.
const quoteReaderFiles = [
  "./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
  "./node_modules/@napi-rs/canvas/*.js",
  "./node_modules/@napi-rs/canvas/package.json",
  "./node_modules/@napi-rs/canvas-*/package.json",
  "./node_modules/@napi-rs/canvas-*/*.node",
];

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_SIGNUDOC_VERSION: version,
    // Whether Vercel BotID is on, decided once at build time so the browser
    // code that adds its proof and the server code that checks it cannot
    // disagree. It only works on Vercel, and is opt-in with BOTID=1. See
    // src/lib/security/botid.ts.
    NEXT_PUBLIC_BOTID:
      process.env.VERCEL === "1" && process.env.BOTID === "1" ? "1" : "",
  },
  images: {
    unoptimized: true,
  },
  // Finished PDFs are drawn with fonts read from disk at runtime, cut down
  // by a WebAssembly subsetter (src/lib/services/pdf-fonts.ts). Listing the
  // files here makes sure they are copied into the deployed functions.
  serverExternalPackages: ["pdfjs-dist"],
  outputFileTracingIncludes: {
    "/workspace/**": quoteReaderFiles,
    "/sign/**": quoteReaderFiles,
    "/api/**": [
      ...quoteReaderFiles,
      "./src/assets/fonts/*.ttf",
      "./node_modules/harfbuzzjs/dist/harfbuzz-subset.wasm",
    ],
  },
  // The static demo resolves its modules and sample PDFs relative to its index.
  async redirects() {
    return [
      {
        source: "/verify/statement",
        destination: "/verify/statement/index.html",
        permanent: false,
      },
    ];
  },
  async rewrites() {
    return [
      // Workspace agreements: the app's own public verifier, on this device.
      { destination: "/verify/tenant/index.html", source: "/verify/tenant" },
    ];
  },
};

export default nextConfig;
