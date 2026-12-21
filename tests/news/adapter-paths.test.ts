import { afterEach, describe, expect, it, vi } from "vitest";
import { SOURCE_IDS, SOURCE_REGISTRY } from "@/lib/news/registry";

const rss2 = `<?xml version="1.0"?><rss><channel><item><title>RSS article</title><link>https://example.com/rss</link><description>Summary</description><pubDate>2025-01-01</pubDate></item></channel></rss>`;
const rdf = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><item><title>RDF article</title><link>https://example.com/rdf</link><description>Summary</description><dc:date>2025-01-01</dc:date></item></rdf:RDF>`;
const atom = `<?xml version="1.0"?><feed><entry><id>entry-1</id><title>Atom article</title><link href="https://example.com/atom"/><published>2025-01-01</published><updated>2025-01-01</updated><author><name>Author</name></author><content>Body</content></entry></feed>`;

function response(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "application/xml" } });
}

describe("workflow source adapters", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("fetches and parses a representative item for every registered source", async () => {
    expect(SOURCE_IDS).toHaveLength(9);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("zenn.dev/api")) {
        return new Response(
          JSON.stringify({
            articles: [
              {
                id: 1,
                title: "Zenn article",
                slug: "zenn-article",
                liked_count: 1,
                bookmarked_count: 1,
                article_type: "tech",
                emoji: "📰",
                published_at: "2025-01-01",
                path: "/articles/zenn-article",
                user: { username: "author", name: "Author" },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("qiita.com")) return response(atom);
      if (url.includes("b.hatena.ne.jp")) return response(rss2);
      if (url.includes("cloud.watch")) return response(rdf);
      if (url.includes("xtech.nikkei")) return response(rdf);
      if (url.includes("zdnet")) return response(rdf);
      return response(rss2);
    });
    vi.stubGlobal("fetch", fetchMock);

    for (const sourceId of SOURCE_IDS) {
      const items = await SOURCE_REGISTRY[sourceId].fetchForWorkflow(1);
      expect(items, sourceId).toHaveLength(1);
      expect(items[0], sourceId).toBeTruthy();
    }
    expect(fetchMock).toHaveBeenCalled();
  });

  it("rejects workflow fetches when the source endpoint returns an error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response("unavailable", 503)),
    );

    for (const sourceId of SOURCE_IDS) {
      await expect(SOURCE_REGISTRY[sourceId].fetchForWorkflow(1), sourceId).rejects.toThrow();
    }
  });
});
