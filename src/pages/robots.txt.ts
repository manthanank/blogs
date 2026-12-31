import type { APIRoute } from "astro";

const getRobotsTxt = (sitemapURL: URL) => `
User-agent: *
Allow: /

Sitemap: ${sitemapURL.href}
`;

export const GET: APIRoute = ({ site }) => {
  const baseUrl = site ? new URL("/blogs/", site) : new URL("https://manthanank.dev/blogs/");
  const sitemapURL = new URL("sitemap-index.xml", baseUrl);
  return new Response(getRobotsTxt(sitemapURL));
};
