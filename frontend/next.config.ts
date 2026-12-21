import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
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
