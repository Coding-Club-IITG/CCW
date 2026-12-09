/** @type {import('next').NextConfig} */
const nextConfig = {
  agentRules: false,

  // Share URLs and OAuth callbacks contain private values
  logging: {
    incomingRequests: {
      ignore: [/^\/(?:interviews|api\/campus-auth)(?:\/|\?|$)/],
    },
  },

  async redirects() {
    return [
      {
        source: "/interviews/manage/:id",
        destination: "/admin/interviews/:id",
        permanent: false,
      },
    ];
  },

  async headers() {
    const headers = [
      { key: "Cache-Control", value: "private, no-store" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ];
    return [
      "/admin/interviews/:path*",
      "/interviews/:path*",
      "/api/campus-auth/:path*",
    ].map((source) => ({ source, headers }));
  },

  experimental: {
    // Request limit for Server Actions
    serverActions: {
      bodySizeLimit: "50mb",
    },
  },

  sassOptions: {
    // Allow bare/relative imports inside _index.scss partials to resolve
    // correctly even when the file is loaded via the @/styles alias.
    // resolve-url-loader strips the file-system context in that case,
    // so we give Dart Sass explicit load paths as a fallback.
    loadPaths: ["./src/styles", "./src/styles/mixins"],
    includePaths: ["./src/styles", "./src/styles/mixins"],
  },
  turbopack: {
    resolveAlias: {
      "@/styles": "./src/styles",
    },
  },
};

export default nextConfig;
