import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeEntities } from "@/lib/news/base/entity-decoder";
import { parseAtomEntries, getText } from "@/lib/news/base/atom-parser";
import { parseRss2 } from "@/lib/news/base/rss2-parser";
import { parseCloudWatchRss } from "@/lib/news/cloudwatch";
import { SOURCE_REGISTRY } from "@/lib/news/registry";

afterEach(() => vi.unstubAllGlobals());

describe("news parser fallback and workflow adapters", () => {
  it("decodes empty, numeric, and object entities", () => {
    expect(decodeEntities("")).toBe("");
    expect(decodeEntities("&#x41;&#66;")).toBe("AB");
    expect(decodeEntities({ "#text": "value" })).toBe("value");
  });

  it("accepts absent Atom entries and converts Atom text nodes", () => {
    expect(parseAtomEntries("<feed></feed>")).toEqual([]);
    expect(
      parseAtomEntries(
        "<feed><id>x</id><title>t</title><entry><title>Article</title></entry></feed>",
      ),
    ).toHaveLength(1);
    expect(getText("plain text")).toBe("plain text");
    expect(getText({ "#text": 42 })).toBe("42");
    expect(getText(null)).toBe("");
  });

  it("returns no RSS2 items when the channel has no items", () => {
    expect(parseRss2("<rss><channel><title>empty</title></channel></rss>")).toEqual([]);
  });

  it("rejects malformed workflow responses from Zenn, Qiita, and Hatena", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("zenn.dev/api")) return Response.json({ articles: null });
        if (url.includes("qiita.com")) return new Response("unavailable", { status: 503 });
        if (url.includes("b.hatena.ne.jp")) return new Response("unavailable", { status: 503 });
        return new Response("unavailable", { status: 503 });
      }),
    );

    await expect(SOURCE_REGISTRY.zenn.fetchForWorkflow(1)).rejects.toThrow(
      "Zenn response has no articles list",
    );
    await expect(SOURCE_REGISTRY.qiita.fetchForWorkflow(1)).rejects.toThrow();
    await expect(SOURCE_REGISTRY.hatena.fetchForWorkflow(1)).rejects.toThrow();
  });

  it("routes CloudWatch RDF parsing through its source module", () => {
    const xml =
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/"><item rdf:about="https://example.com/a"><title>A</title><link>https://example.com/a</link></item></rdf:RDF>';
    expect(parseCloudWatchRss(xml)).toHaveLength(1);
  });
});
