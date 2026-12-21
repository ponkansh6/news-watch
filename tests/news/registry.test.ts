import { describe, expect, it } from "vitest";
import {
  extractDescription,
  normalizeUnknownSource,
  SOURCE_IDS,
  SOURCE_REGISTRY,
} from "@/lib/news/registry";

describe("source registry", () => {
  it("keeps registered source identifiers unique and resolves adapters", () => {
    expect(SOURCE_IDS).toEqual([
      "zenn",
      "qiita",
      "yamadashy",
      "itmedia",
      "codezine",
      "zdnet",
      "xtech",
      "cloudwatch",
      "hatena",
    ]);
    expect(SOURCE_IDS.every((id) => SOURCE_REGISTRY[id])).toBe(true);
  });

  it("extracts descriptions and content while preserving empty descriptions", () => {
    expect(extractDescription({ description: "summary", content: "body" })).toBe("summary");
    expect(extractDescription({ description: null, content: "body" })).toBeNull();
    expect(extractDescription({ content: "body" })).toBe("body");
    expect(extractDescription(null)).toBeNull();
    expect(extractDescription("text")).toBeNull();
  });

  it("normalizes unknown source fields using their supported fallbacks", () => {
    expect(
      normalizeUnknownSource(
        {
          title: "title",
          link: "https://example.com",
          published: "published",
          source: { name: "Other" },
          creator: "Author",
          content: "description",
        },
        "other",
      ),
    ).toMatchObject({
      title: "title",
      url: "https://example.com",
      publishedAt: "published",
      sourceName: "Other",
      author: "Author",
      description: "description",
      sourceId: "other",
      urlToImage: null,
    });
    expect(normalizeUnknownSource({ title: "empty" }, "other")).toMatchObject({
      url: "",
      sourceName: null,
      author: null,
    });
  });

  it("maps each source adapter to normalized article fields", () => {
    const cases: Array<[string, unknown, Record<string, unknown>]> = [
      [
        "zenn",
        { title: "Zenn", path: "/topics/ts", published_at: "date", user: { username: "zen" } },
        { url: "https://zenn.dev/topics/ts", author: "zen", sourceName: "Zenn" },
      ],
      [
        "qiita",
        {
          title: "Qiita",
          link: { "@_href": "https://qiita.com/a" },
          published: "date",
          author: { name: "q" },
        },
        { url: "https://qiita.com/a", author: "q", sourceName: "Qiita" },
      ],
      [
        "yamadashy",
        { title: "Blog", link: "https://example.com", pubDate: "date", author: "y" },
        { url: "https://example.com", author: "y", sourceName: "Tech Blog" },
      ],
      [
        "itmedia",
        { title: "IT", link: "https://example.com", pubDate: "date" },
        { url: "https://example.com", author: null, sourceName: "@IT" },
      ],
      [
        "codezine",
        { title: "Code", link: "https://example.com", pubDate: "date" },
        { url: "https://example.com", author: null, sourceName: "CodeZine" },
      ],
      [
        "zdnet",
        { title: "ZD", link: "https://example.com", date: "date", creator: "z" },
        { url: "https://example.com", author: "z", sourceName: "ZDNet Japan" },
      ],
      [
        "xtech",
        { title: "X", link: "https://example.com", date: "date", creator: "x" },
        { url: "https://example.com", author: "x", sourceName: "日経クロステック" },
      ],
      [
        "cloudwatch",
        { title: "Cloud", link: "https://example.com", date: "date", creator: "c" },
        { url: "https://example.com", author: "c", sourceName: "クラウド Watch" },
      ],
      [
        "hatena",
        { title: "Hatena", link: "https://example.com", pubDate: "date", author: "h" },
        { url: "https://example.com", author: "h", sourceName: "Hatena Blog" },
      ],
    ];

    for (const [id, item, expected] of cases) {
      expect(
        SOURCE_REGISTRY[id as keyof typeof SOURCE_REGISTRY].toArticle(item as never, id),
      ).toMatchObject({
        title: expect.any(String),
        description: null,
        urlToImage: null,
        publishedAt: "date",
        sourceId: id,
        ...expected,
      });
    }
  });
});
