import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../core/logger";
import { MAX_PAGE_CHARACTERS, fetchUrlText, htmlToText } from "./fetch-url";

const logger = createLogger("silent");

function mockFetch(response: Response) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("htmlToText", () => {
  it("keeps the title and readable text and drops scripts, styles and tags", () => {
    const html = `<html><head><title>Big &amp; News</title><style>p { color: red; }</style></head>
<body><script>alert("hi")</script><nav><a href="/">Home</a></nav>
<h1>Headline</h1><p>First   paragraph&nbsp;with <b>bold</b> text.</p><p>It&#39;s &#x2014; done.</p></body></html>`;
    expect(htmlToText(html)).toBe("Big & News\n\nHome\nHeadline\nFirst paragraph with bold text.\nIt's — done.");
  });
});

describe("fetchUrlText", () => {
  it("reads x.com posts through the fxtwitter API", async () => {
    const fetchMock = mockFetch(
      Response.json({
        code: 200,
        message: "OK",
        tweet: {
          url: "https://x.com/WatcherGuru/status/2130325334709223469",
          text: "JUST IN: something happened",
          created_at: "Tue Dec 08 15:35:13 +0000 2026",
          likes: 10,
          retweets: 2,
          replies: 3,
          author: { name: "Watcher Guru", screen_name: "WatcherGuru" },
          media: { all: [{ type: "photo", url: "https://pbs.twimg.com/media/a.jpg" }] },
          quote: null,
        },
      }),
    );

    const text = await fetchUrlText(
      "https://x.com/WatcherGuru/status/2130325334709223469?s=19",
      logger,
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://api.fxtwitter.com/status/2130325334709223469",
    );
    expect(text).toBe(
      [
        "Watcher Guru (@WatcherGuru), Tue Dec 08 15:35:13 +0000 2026",
        "https://x.com/WatcherGuru/status/2130325334709223469",
        "JUST IN: something happened",
        "10 likes, 2 reposts, 3 replies",
        "[photo: https://pbs.twimg.com/media/a.jpg]",
      ].join("\n"),
    );
  });

  it("reads other x.com pages through Jina Reader", async () => {
    const fetchMock = mockFetch(
      new Response("Title: Watcher Guru on X", { headers: { "content-type": "text/plain" } }),
    );

    const text = await fetchUrlText("https://twitter.com/WatcherGuru", logger);

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://r.jina.ai/https://twitter.com/WatcherGuru");
    expect(text).toBe("Title: Watcher Guru on X");
  });

  it("strips HTML pages and truncates long ones", async () => {
    mockFetch(
      new Response(`<p>${"a".repeat(MAX_PAGE_CHARACTERS + 50)}</p>`, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    const text = await fetchUrlText("https://example.com/article", logger);

    expect(text).toBe(`${"a".repeat(MAX_PAGE_CHARACTERS)}\n\n[truncated, 50 more characters]`);
  });

  it("reports HTTP errors, timeouts, non-text content and bad URLs", async () => {
    mockFetch(new Response("nope", { status: 404 }));
    expect(await fetchUrlText("https://example.com/missing", logger)).toBe(
      "Couldn't fetch https://example.com/missing: HTTP 404.",
    );

    mockFetch(new Response("binary", { headers: { "content-type": "application/pdf" } }));
    expect(await fetchUrlText("https://example.com/file.pdf", logger)).toBe(
      "https://example.com/file.pdf is application/pdf, not a readable page.",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new DOMException("timed out", "TimeoutError")),
    );
    expect(await fetchUrlText("https://example.com/slow", logger)).toBe(
      "Timed out fetching https://example.com/slow.",
    );

    expect(await fetchUrlText("not a url", logger)).toBe("Not a valid URL: not a url");
    expect(await fetchUrlText("ftp://example.com", logger)).toBe(
      "Only http and https URLs can be fetched: ftp://example.com",
    );
  });
});
