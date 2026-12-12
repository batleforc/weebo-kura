import { describe, expect, it, vi } from "vitest";

import type { EntryState } from "@/api/generated/types.gen";
import { MAX_CANVAS_NOTES, renderFile } from "./canvas";
import { ENTRY_LINK, frameDocument } from "./render";

const entry = (path: string, id: string): EntryState => ({
  entry: id,
  path,
  revision: `r-${id}`,
  seq: 1,
  size: 10,
  deleted: false,
  blob: `b-${id}`,
});
const listed = [
  entry("PNJ/50% #1.md", "n"),
  entry("map.png", "map"),
  entry("other.canvas", "o"),
];
const bytes = (value: unknown) =>
  new TextEncoder().encode(
    typeof value === "string" ? value : JSON.stringify(value),
  );
const box = (id: string, x: number, more: object) => ({
  id,
  x,
  y: 0,
  width: 100,
  height: 50,
  ...more,
});
async function draw(
  canvas: unknown,
  load: (e: EntryState) => Promise<Uint8Array | null> = async () => null,
) {
  const rendered = await renderFile(
    "a.canvas",
    bytes(canvas),
    listed,
    load,
    "Actual size",
  );
  if (!rendered) return null;
  return new DOMParser().parseFromString(
    await frameDocument(rendered, load),
    "text/html",
  );
}

describe("canvas", () => {
  it("places the cards, with the notes, images and links they hold", async () => {
    const doc = await draw(
      {
        nodes: [
          box("g", -200, { type: "group", label: "Act <1>", width: 600 }),
          box("t", -100, { type: "text", text: "**bold**", color: "4" }),
          box("f", 100, { type: "file", file: "PNJ/50% #1.md", color: "#f00" }),
          box("i", 250, { type: "file", file: "map.png" }),
          box("c", 250, { type: "file", file: "other.canvas" }),
          box("h", 250, { type: "file", file: "MJ/secret.md" }),
          box("l", 250, { type: "link", url: "https://example.org/a" }),
        ],
      },
      async (e) => bytes(e.entry === "n" ? "# The innkeeper" : "png"),
    );
    const svg = doc?.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("-240 -40 680 130");
    expect(svg?.querySelector("text")?.textContent).toBe("Act <1>");
    expect(svg?.querySelector("g.c4 strong")?.textContent).toBe("bold");
    const note = svg?.querySelector('g[color="#f00"]');
    expect(note?.querySelector("h1")?.textContent).toBe("The innkeeper");
    expect(note?.querySelector("a")?.getAttribute("href")).toBe(
      `${ENTRY_LINK}n`,
    );
    expect(svg?.querySelector("img")?.src).toMatch(/^data:image\/png/);
    expect(svg?.querySelector(`a[href="${ENTRY_LINK}o"]`)).not.toBeNull();
    // Not listed: its name only, not the folder it is in (T2).
    expect(svg?.querySelector(".unshared")?.textContent).toBe("secret");
    expect(svg?.outerHTML).not.toContain("MJ");
    expect(
      svg?.querySelector('a[href="https://example.org/a"]'),
    ).not.toBeNull();
  });

  it("draws edges between the sides named, or the facing ones", async () => {
    const nodes = [
      box("a", 0, { type: "text", text: "a" }),
      box("b", 300, { type: "text", text: "b" }),
    ];
    const doc = await draw({
      nodes,
      edges: [
        { fromNode: "a", toNode: "b", label: "knows" },
        {
          fromNode: "a",
          fromSide: "bottom",
          fromEnd: "arrow",
          toNode: "b",
          toSide: "top",
        },
        { fromNode: "a", toNode: "b", toEnd: "none" },
        { fromNode: "a", toNode: "gone" },
      ],
    });
    const edges = Array.from(doc?.querySelectorAll(".edge") ?? []);
    expect(edges.map((e) => e.getAttribute("d"))).toEqual([
      "M100 25C200 25 200 25 300 25",
      expect.stringMatching(/^M50 50C50 .* 350 0$/),
      "M100 25C200 25 200 25 300 25",
    ]);
    expect(doc?.querySelectorAll(".arrow")).toHaveLength(3);
    expect(doc?.querySelector(".arrow")?.getAttribute("d")).toBe(
      "M300 25L288 19L288 31Z",
    );
    expect(doc?.querySelector("text")?.textContent).toBe("knows");
  });

  it("lets nothing through that runs or calls out (T6, T7)", async () => {
    const evil = '"><script>alert(1)</script><img src=x onerror=alert(1)>';
    const doc = await draw({
      nodes: [
        box("g", 0, { type: "group", label: evil, color: evil }),
        box("t", 0, {
          type: "text",
          text: `</div></foreignObject></svg>${evil}`,
        }),
        box("f", 0, { type: "file", file: evil }),
        box("l", 0, { type: "link", url: "javascript:alert(1)" }),
        box("m", 0, { type: "link", url: `https://x.example/${evil}` }),
        box(evil, 0, { type: "text", text: "x", width: evil }),
      ],
      edges: [{ fromNode: "g", toNode: "t", label: evil, fromSide: evil }],
    });
    expect(doc?.querySelectorAll("script")).toHaveLength(1); // the bridge
    expect(doc?.querySelectorAll("img, iframe, style")).toHaveLength(0);
    expect(doc?.querySelectorAll(".card")).toHaveLength(4);
    for (const el of Array.from(doc?.body.querySelectorAll("*") ?? []))
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name, el.outerHTML).not.toMatch(/^on|^style$/i);
        if (attr.name === "href")
          expect(attr.value).toMatch(/^(#|https?:\/\/)/);
      }
  });

  it("embeds a bounded number of notes, and keeps the link of one it cannot read", async () => {
    const load = vi.fn(async () => {
      throw new Error("429");
    });
    const doc = await draw(
      {
        nodes: Array.from({ length: MAX_CANVAS_NOTES + 5 }, (_, i) =>
          box(`${i}`, i, { type: "file", file: "PNJ/50% #1.md" }),
        ),
      },
      load,
    );
    expect(load).toHaveBeenCalledTimes(MAX_CANVAS_NOTES);
    expect(doc?.querySelectorAll(".card a")).toHaveLength(MAX_CANVAS_NOTES + 5);
  });

  it("shows an empty canvas, and refuses what is not one", async () => {
    expect((await draw(""))?.querySelector("svg")).not.toBeNull();
    expect(await draw("{ not json")).toBeNull();
    expect(await draw("null")).toBeNull();
  });
});
