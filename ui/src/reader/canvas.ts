/**
 * An Obsidian canvas (jsoncanvas.org 1.0) as one SVG for the note frame: the
 * frame allows no inline style, so places and sizes are SVG attributes. The
 * text of every card goes through `renderNote`, with its rules: raw HTML off,
 * links and images only to listed entries, sanitised.
 */
import MarkdownIt from "markdown-it";

import type { EntryState } from "@/api/generated/types.gen";
import { MAX_RENDER, type Rendered, renderNote } from "./render";
import { noteName, resolver } from "./tree";

/** The files the reader renders; any other is a download. */
export const READABLE = /\.(md|canvas)$/i;
export const isCanvas = (path: string) => /\.canvas$/i.test(path);
/** The most notes shown inside one canvas; the next ones are links. Each is a
 * `chunks/batch` call, and a device has 60 a minute. */
export const MAX_CANVAS_NOTES = 20;

const PAD = 40;
const ARROW = 12;
/** Each side of a card, as the direction that leaves it. */
const SIDES = {
  top: [0, -1],
  right: [1, 0],
  bottom: [0, 1],
  left: [-1, 0],
} as const;
type Side = keyof typeof SIDES;

interface Box {
  id?: unknown;
  type?: unknown;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: unknown;
  text?: unknown;
  file?: unknown;
  url?: unknown;
  label?: unknown;
}
interface Edge {
  fromNode?: unknown;
  fromSide?: unknown;
  fromEnd?: unknown;
  toNode?: unknown;
  toSide?: unknown;
  toEnd?: unknown;
  color?: unknown;
  label?: unknown;
}

const esc = new MarkdownIt().utils.escapeHtml;
const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value.filter((v) => v && typeof v === "object") : [];
const isBox = (n: unknown): n is Box => {
  const { x, y, width, height } = n as Box;
  return (
    [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
  );
};

/** A preset ("1" to "6") is a class of frame.css, a hex colour an attribute. */
function tint(color: unknown): string {
  if (typeof color !== "string") return "";
  if (/^[1-6]$/.test(color)) return ` class="c${color}"`;
  return /^#[0-9a-f]{3,8}$/i.test(color) ? ` color="${color}"` : "";
}

/** The side an edge names, else the one that faces the other card. */
function sideOf(named: unknown, from: Box, to: Box): Side {
  if (typeof named === "string" && Object.hasOwn(SIDES, named))
    return named as Side;
  const dx = to.x + to.width / 2 - from.x - from.width / 2;
  const dy = to.y + to.height / 2 - from.y - from.height / 2;
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? "right" : "left";
  return dy > 0 ? "bottom" : "top";
}

function drawEdge(edge: Edge, from: Box, to: Box): string {
  const end = (box: Box, side: Side) => {
    const [nx, ny] = SIDES[side];
    const x = box.x + (box.width * (1 + nx)) / 2;
    const y = box.y + (box.height * (1 + ny)) / 2;
    return { nx, ny, x, y };
  };
  const a = end(from, sideOf(edge.fromSide, from, to));
  const b = end(to, sideOf(edge.toSide, to, from));
  const pull = Math.max(PAD, Math.hypot(b.x - a.x, b.y - a.y) / 2);
  const c = { x: a.x + a.nx * pull, y: a.y + a.ny * pull };
  const d = { x: b.x + b.nx * pull, y: b.y + b.ny * pull };
  const arrow = ({ nx, ny, x, y }: typeof a) => {
    const [bx, by, w] = [x + nx * ARROW, y + ny * ARROW, ARROW / 2];
    return `<path class="arrow" d="M${x} ${y}L${bx + ny * w} ${by + nx * w}L${bx - ny * w} ${by - nx * w}Z"/>`;
  };
  const label =
    typeof edge.label === "string" && edge.label
      ? `<text text-anchor="middle" x="${(a.x + 3 * c.x + 3 * d.x + b.x) / 8}" y="${(a.y + 3 * c.y + 3 * d.y + b.y) / 8}">${esc(edge.label)}</text>`
      : "";
  return (
    `<g${tint(edge.color)}><path class="edge" d="M${a.x} ${a.y}C${c.x} ${c.y} ${d.x} ${d.y} ${b.x} ${b.y}"/>` +
    // The format's defaults: an arrow at the end, none at the start.
    `${edge.fromEnd === "arrow" ? arrow(a) : ""}${edge.toEnd === "none" ? "" : arrow(b)}${label}</g>`
  );
}

/** `null` when the file is not a canvas this can read. */
async function renderCanvas(
  source: string,
  entries: readonly EntryState[],
  load: (e: EntryState) => Promise<Uint8Array | null>,
  actualSize: string,
): Promise<Rendered | null> {
  const images: EntryState[] = [];
  const find = resolver(entries);
  const render = (markdown: string): string => {
    const rendered = renderNote(markdown, entries, find);
    images.push(...rendered.images);
    return rendered.body;
  };
  let notes = 0;
  let budget = MAX_RENDER;
  // shortcut: `subpath` (one heading of the note) is ignored, the whole note shows; cut it here if asked.
  const fileCard = async (path: string): Promise<string> => {
    // Encoded: a path may hold `#`, `%` or `|`, which a wikilink reads otherwise.
    const target = encodeURIComponent(path);
    const link = render(
      `![[${target}|${noteName(path).replace(/[[\]|]/g, " ")}]]`,
    );
    const e = find(target);
    if (!e || !/\.md$/i.test(e.path)) return link;
    if (++notes > MAX_CANVAS_NOTES || e.size > budget) return link;
    budget -= e.size;
    // A note that cannot be read leaves its link, not a broken canvas.
    const bytes = await load(e).catch(() => null);
    return bytes ? link + render(new TextDecoder().decode(bytes)) : link;
  };
  const card = async (n: Box): Promise<string> => {
    if (n.type === "text" && typeof n.text === "string") return render(n.text);
    if (n.type === "file" && typeof n.file === "string")
      return fileCard(n.file);
    // Obsidian embeds the page; here a link, as nothing calls out by itself (T7).
    if (n.type === "link" && typeof n.url === "string")
      return render(`<${n.url}>`);
    return "";
  };

  try {
    // Obsidian creates a canvas as an empty file.
    const raw = JSON.parse(source.trim() || "{}");
    const boxes = list(raw.nodes).filter(isBox);
    const groups = boxes.filter((n) => n.type === "group");
    const cards = boxes.filter((n) => n.type !== "group");
    const byId = new Map(boxes.map((n) => [n.id, n]));
    // One at a time: the server refuses a ninth `chunks/batch` call at once.
    const bodies: string[] = [];
    for (const n of cards) bodies.push(await card(n));

    const rect = (n: Box) =>
      `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}"/>`;
    const parts = [
      ...groups.map(
        (n) =>
          `<g${tint(n.color)}><g class="group">${rect(n)}</g>${typeof n.label === "string" ? `<text x="${n.x}" y="${n.y - 8}">${esc(n.label)}</text>` : ""}</g>`,
      ),
      ...(list(raw.edges) as Edge[]).map((edge) => {
        const from = byId.get(edge.fromNode);
        const to = byId.get(edge.toNode);
        return from && to ? drawEdge(edge, from, to) : "";
      }),
      ...cards.map(
        (n, i) =>
          `<g${tint(n.color)}>${rect(n)}<foreignObject x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}"><div class="card">${bodies[i]}</div></foreignObject></g>`,
      ),
    ];
    const all = boxes.length ? boxes : [{ x: 0, y: 0, width: 1, height: 1 }];
    const left = Math.min(...all.map((n) => n.x)) - PAD;
    const top = Math.min(...all.map((n) => n.y)) - PAD;
    const width = Math.max(...all.map((n) => n.x + n.width)) + PAD - left;
    const height = Math.max(...all.map((n) => n.y + n.height)) + PAD - top;
    return {
      body:
        `<label class="actual"><input type="checkbox"> ${esc(actualSize)}</label>` +
        `<svg class="canvas" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}">${parts.join("")}</svg>`,
      images,
    };
  } catch {
    return null;
  }
}

/** A `READABLE` file as the frame's body; `null` when it is not what its name says. */
export async function renderFile(
  path: string,
  bytes: Uint8Array,
  entries: readonly EntryState[],
  load: (e: EntryState) => Promise<Uint8Array | null>,
  actualSize: string,
): Promise<Rendered | null> {
  const text = new TextDecoder().decode(bytes);
  return isCanvas(path)
    ? renderCanvas(text, entries, load, actualSize)
    : renderNote(text, entries);
}
