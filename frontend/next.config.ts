import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  async rewrites() {
    return [
      { source: "/video-engine/projects/:path*", destination: "/video-engine/index.html" },
      { source: "/video-engine/editor/:path*", destination: "/video-engine/index.html" },
    ];
  },
  distDir: process.env.NEXT_DIST_DIR || ".next",
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "www\\.fastyoupu\\.com" }],
        destination: "https://fastyoupu.com/:path*",
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
