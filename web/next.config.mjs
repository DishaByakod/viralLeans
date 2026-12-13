/** Same-origin proxy: the browser only ever talks to :3000, so the session cookie is first-party. */
export default {
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${process.env.API_URL ?? "http://127.0.0.1:4000"}/api/:path*` }];
  },
  experimental: { proxyTimeout: 120000 },
};
