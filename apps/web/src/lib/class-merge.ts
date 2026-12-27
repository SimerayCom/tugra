// Tailwind class conflict resolution: when two classes set the same CSS
// property (with the same variants), the later one wins and the earlier one is
// dropped. This is the small subset of tailwind-merge semantics that the
// vendored shadcn/ReUI components rely on (a caller's `className` overriding a
// component default). Classes this file does not know are always kept, so the
// worst case is a redundant class, never a lost one.
//
// Pure module (no DOM, no React).

type Resolver = string | ((value: string) => string | null);

const LEN_ARB = /^\[(?:length:.+|(?:percentage:)?-?\d*\.?\d+[a-z%]*)\]$/;

/** `border-2`, `border-[3px]`, bare `border`: a width rather than a color. */
const isWidth = (v: string): boolean => v === "" || /^\d+(?:\.\d+)?$/.test(v) || LEN_ARB.test(v) || /^\(length:/.test(v);

const FONT_SIZE = /^(?:xs|sm|base|lg|xl|[2-9]xl)$/;
const FONT_WEIGHT = /^(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/;

const SIDES = ["x", "y", "t", "r", "b", "l", "s", "e"] as const;

function edge(name: string, wide: (v: string) => boolean, nameWide: string, nameColor: string): [string, Resolver][] {
  return SIDES.map((s): [string, Resolver] => [`${name}-${s}`, (v) => (wide(v) ? `${nameWide}-${s}` : `${nameColor}-${s}`)]);
}

const WORDS: Record<string, string> = {};
function words(group: string, list: string): void {
  for (const w of list.split(" ")) WORDS[w] = group;
}
words("display", "block inline-block inline flex inline-flex grid inline-grid contents table inline-table table-caption table-cell table-column table-column-group table-footer-group table-header-group table-row-group table-row flow-root list-item hidden");
words("position", "static fixed absolute relative sticky");
words("visibility", "visible invisible collapse");
words("sr", "sr-only not-sr-only");
words("text-decoration", "underline overline line-through no-underline");
words("font-style", "italic not-italic");
words("text-transform", "uppercase lowercase capitalize normal-case");
words("overflow-trunc", "truncate");
words("isolation", "isolate isolation-auto");
words("border-style", "border-solid border-dashed border-dotted border-double border-hidden border-none");
words("grow", "grow");
words("shrink", "shrink");
words("ring-inset", "ring-inset");
words("float", "float-left float-right float-none float-start float-end");
words("caption-side", "caption-top caption-bottom");
words("box-sizing", "box-border box-content");

const PREFIXES: [string, Resolver][] = [
  ["p", "p"], ["px", "px"], ["py", "py"], ["pt", "pt"], ["pr", "pr"], ["pb", "pb"], ["pl", "pl"], ["ps", "ps"], ["pe", "pe"],
  ["m", "m"], ["mx", "mx"], ["my", "my"], ["mt", "mt"], ["mr", "mr"], ["mb", "mb"], ["ml", "ml"], ["ms", "ms"], ["me", "me"],
  ["size", "size"], ["w", "w"], ["h", "h"], ["min-w", "min-w"], ["min-h", "min-h"], ["max-w", "max-w"], ["max-h", "max-h"],
  ["gap", "gap"], ["gap-x", "gap-x"], ["gap-y", "gap-y"], ["space-x", "space-x"], ["space-y", "space-y"],
  ["inset", "inset"], ["inset-x", "inset-x"], ["inset-y", "inset-y"], ["inset-s", "start"], ["inset-e", "end"],
  ["inset-ring", (v) => (isWidth(v) ? "inset-ring-w" : "inset-ring-color")], ["top", "top"], ["right", "right"], ["bottom", "bottom"], ["left", "left"], ["start", "start"], ["end", "end"],
  ["z", "z"], ["order", "order"], ["basis", "basis"], ["grow", "grow"], ["shrink", "shrink"],
  ["flex", (v) => {
    if (/^(?:row|row-reverse|col|col-reverse)$/.test(v)) return "flex-direction";
    if (/^(?:wrap|wrap-reverse|nowrap)$/.test(v)) return "flex-wrap";
    return v === "" ? "display" : "flex";
  }],
  ["overflow", "overflow"], ["overflow-x", "overflow-x"], ["overflow-y", "overflow-y"],
  ["overscroll", "overscroll"], ["overscroll-x", "overscroll-x"], ["overscroll-y", "overscroll-y"], ["align", "align"],
  ["rounded", "rounded"], ["rounded-s", "rounded-s"], ["rounded-e", "rounded-e"], ["rounded-t", "rounded-t"], ["rounded-r", "rounded-r"], ["rounded-b", "rounded-b"], ["rounded-l", "rounded-l"],
  ["rounded-ss", "rounded-ss"], ["rounded-se", "rounded-se"], ["rounded-ee", "rounded-ee"], ["rounded-es", "rounded-es"], ["rounded-tl", "rounded-tl"], ["rounded-tr", "rounded-tr"], ["rounded-br", "rounded-br"], ["rounded-bl", "rounded-bl"],
  ["border", (v) => {
    if (isWidth(v)) return "border-w";
    if (/^(?:solid|dashed|dotted|double|hidden|none)$/.test(v)) return "border-style";
    if (v === "collapse" || v === "separate") return "border-collapse";
    return "border-color";
  }],
  ["border-spacing", "border-spacing"],
  ...edge("border", isWidth, "border-w", "border-color"),
  ["divide-x", "divide-x"], ["divide-y", "divide-y"],
  ["divide", (v) => (/^(?:solid|dashed|dotted|double|none)$/.test(v) ? "divide-style" : "divide-color")],
  ["outline", (v) => {
    if (/^(?:none|solid|dashed|dotted|double|hidden)$/.test(v)) return "outline-style";
    return isWidth(v) ? "outline-w" : "outline-color";
  }],
  ["outline-offset", "outline-offset"],
  ["ring", (v) => (isWidth(v) ? "ring-w" : "ring-color")],
  ["ring-offset", (v) => (isWidth(v) ? "ring-offset-w" : "ring-offset-color")],
  ["shadow", (v) => (v === "" || /^(?:2xs|xs|sm|md|lg|xl|2xl|inner|none)$/.test(v) || (/^\[/.test(v) && !/^\[(?:#|rgb|hsl|oklch|oklab|color:|var\()/.test(v)) ? "shadow" : "shadow-color")],
  ["inset-shadow", (v) => (v === "" || /^(?:2xs|xs|sm|md|lg|xl|2xl|none)$/.test(v) ? "inset-shadow" : "inset-shadow-color")],
  ["drop-shadow", "drop-shadow"],
  ["opacity", "opacity"],
  ["text", (v) => {
    const base = v.replace(/\/.*$/, "");
    if (FONT_SIZE.test(base) || LEN_ARB.test(base)) return "font-size";
    if (/^(?:left|center|right|justify|start|end)$/.test(v)) return "text-align";
    if (/^(?:wrap|nowrap|balance|pretty)$/.test(v)) return "text-wrap";
    if (v === "ellipsis" || v === "clip") return "text-overflow";
    return "text-color";
  }],
  ["font", (v) => {
    if (FONT_WEIGHT.test(v)) return "font-weight";
    if (/^(?:sans|serif|mono|heading)$/.test(v) || /^\[.*\]$/.test(v)) return /^\[\d+\]$/.test(v) ? "font-weight" : "font-family";
    return null;
  }],
  ["leading", "leading"], ["tracking", "tracking"], ["line-clamp", "line-clamp"], ["indent", "indent"],
  ["whitespace", "whitespace"], ["break", "break"], ["wrap", "wrap"],
  ["decoration", (v) => (/^(?:solid|double|dotted|dashed|wavy)$/.test(v) ? "decoration-style" : isWidth(v) || v === "from-font" || v === "auto" ? "decoration-w" : "decoration-color")],
  ["underline-offset", "underline-offset"],
  ["bg", (v) => {
    if (/^(?:auto|cover|contain)$/.test(v) || /^\[length:/.test(v)) return "bg-size";
    if (/^(?:center|top|bottom|left|right|top-left|top-right|bottom-left|bottom-right|left-top|left-bottom|right-top|right-bottom)$/.test(v) || /^\[position:/.test(v)) return "bg-position";
    if (/^(?:repeat|no-repeat|repeat-x|repeat-y|repeat-round|repeat-space)$/.test(v)) return "bg-repeat";
    if (/^(?:fixed|local|scroll)$/.test(v)) return "bg-attachment";
    if (/^clip-/.test(v)) return "bg-clip";
    if (/^origin-/.test(v)) return "bg-origin";
    if (/^blend-/.test(v)) return "bg-blend";
    if (v === "none" || /^(?:linear|radial|conic|gradient|\[url|\[image:|\(image:)/.test(v)) return "bg-image";
    return "bg-color";
  }],
  ["from", "from"], ["via", "via"], ["to", "to"],
  ["fill", "fill"], ["stroke", (v) => (isWidth(v) ? "stroke-w" : "stroke-color")],
  ["object", (v) => (/^(?:contain|cover|fill|none|scale-down)$/.test(v) ? "object-fit" : "object-position")],
  ["aspect", "aspect"], ["columns", "columns"],
  ["grid-cols", "grid-cols"], ["grid-rows", "grid-rows"], ["grid-flow", "grid-flow"], ["auto-cols", "auto-cols"], ["auto-rows", "auto-rows"],
  ["col", "col"], ["col-span", "col-span"], ["col-start", "col-start"], ["col-end", "col-end"],
  ["row", "row"], ["row-span", "row-span"], ["row-start", "row-start"], ["row-end", "row-end"],
  ["justify", "justify"], ["justify-items", "justify-items"], ["justify-self", "justify-self"],
  ["items", "items"], ["content", (v) => (/^(?:normal|center|start|end|between|around|evenly|baseline|stretch)$/.test(v) ? "align-content" : "content")],
  ["self", "self"], ["place-content", "place-content"], ["place-items", "place-items"], ["place-self", "place-self"],
  ["translate", "translate"], ["translate-x", "translate-x"], ["translate-y", "translate-y"], ["translate-z", "translate-z"],
  ["scale", "scale"], ["scale-x", "scale-x"], ["scale-y", "scale-y"], ["rotate", "rotate"], ["skew-x", "skew-x"], ["skew-y", "skew-y"], ["origin", "origin"],
  ["transition", "transition"], ["duration", "duration"], ["delay", "delay"], ["ease", "ease"], ["animate", "animate"],
  ["cursor", "cursor"], ["select", "select"], ["pointer-events", "pointer-events"], ["resize", "resize"], ["appearance", "appearance"],
  ["touch", "touch"], ["will-change", "will-change"], ["accent", "accent"], ["caret", "caret"], ["list", "list"],
  ["blur", "blur"], ["brightness", "brightness"], ["contrast", "contrast"], ["grayscale", "grayscale"], ["invert", "invert"],
  ["saturate", "saturate"], ["sepia", "sepia"], ["hue-rotate", "hue-rotate"],
  ["backdrop-blur", "backdrop-blur"], ["backdrop-brightness", "backdrop-brightness"], ["backdrop-opacity", "backdrop-opacity"],
  ["table", "table-layout"], ["mix-blend", "mix-blend"], ["scroll-smooth", "scroll-behavior"],
];

const SORTED = [...PREFIXES].sort((a, b) => b[0].length - a[0].length);

// Setting the first group overrides every property of the groups it lists.
const CONFLICTS: Record<string, string[]> = {
  p: ["px", "py", "pt", "pr", "pb", "pl", "ps", "pe"],
  px: ["pr", "pl", "ps", "pe"],
  py: ["pt", "pb"],
  m: ["mx", "my", "mt", "mr", "mb", "ml", "ms", "me"],
  mx: ["mr", "ml", "ms", "me"],
  my: ["mt", "mb"],
  size: ["w", "h"],
  gap: ["gap-x", "gap-y"],
  inset: ["inset-x", "inset-y", "start", "end", "top", "right", "bottom", "left"],
  "inset-x": ["left", "right", "start", "end"],
  "inset-y": ["top", "bottom"],
  overflow: ["overflow-x", "overflow-y"],
  overscroll: ["overscroll-x", "overscroll-y"],
  rounded: ["rounded-s", "rounded-e", "rounded-t", "rounded-r", "rounded-b", "rounded-l", "rounded-ss", "rounded-se", "rounded-ee", "rounded-es", "rounded-tl", "rounded-tr", "rounded-br", "rounded-bl"],
  "rounded-s": ["rounded-ss", "rounded-es"],
  "rounded-e": ["rounded-se", "rounded-ee"],
  "rounded-t": ["rounded-tl", "rounded-tr"],
  "rounded-r": ["rounded-tr", "rounded-br"],
  "rounded-b": ["rounded-br", "rounded-bl"],
  "rounded-l": ["rounded-tl", "rounded-bl"],
  "border-w": ["border-w-x", "border-w-y", "border-w-s", "border-w-e", "border-w-t", "border-w-r", "border-w-b", "border-w-l"],
  "border-w-x": ["border-w-r", "border-w-l"],
  "border-w-y": ["border-w-t", "border-w-b"],
  "border-color": ["border-color-x", "border-color-y", "border-color-s", "border-color-e", "border-color-t", "border-color-r", "border-color-b", "border-color-l"],
  "border-color-x": ["border-color-r", "border-color-l"],
  "border-color-y": ["border-color-t", "border-color-b"],
  "font-size": ["leading"],
  "line-clamp": ["display", "overflow"],
  flex: ["grow", "shrink", "basis"],
  translate: ["translate-x", "translate-y"],
  scale: ["scale-x", "scale-y"],
  col: ["col-start", "col-end"],
  row: ["row-start", "row-end"],
};

/** Splits on `sep` outside [] and (). */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth--;
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Conflict group of a utility without variants, or null when unknown. */
export function classGroup(utility: string): string | null {
  let b = utility.startsWith("-") ? utility.slice(1) : utility;
  if (b.startsWith("[") && b.endsWith("]")) {
    const i = b.indexOf(":");
    return i > 1 ? `arb:${b.slice(1, i)}` : null;
  }
  const w = WORDS[b];
  if (w) return w;
  if (b === "@container" || b.startsWith("@container/")) return "container";
  const slash = splitTop(b, "/");
  if (slash.length > 1) b = slash.slice(0, -1).join("/");
  for (const [prefix, resolver] of SORTED) {
    let value: string;
    if (b === prefix) value = "";
    else if (b.startsWith(`${prefix}-`)) value = b.slice(prefix.length + 1);
    else continue;
    const g = typeof resolver === "string" ? resolver : resolver(value);
    if (g) return g;
    if (typeof resolver !== "string") return null;
  }
  return null;
}

interface Parsed {
  /** Variant and important prefix: classes only conflict when this matches. */
  prefix: string;
  group: string | null;
}

function parse(cls: string): Parsed {
  const parts = splitTop(cls, ":");
  let utility = parts[parts.length - 1];
  const variants = parts.slice(0, -1);
  let important = "";
  if (utility.startsWith("!")) {
    important = "!";
    utility = utility.slice(1);
  } else if (utility.endsWith("!")) {
    important = "!";
    utility = utility.slice(0, -1);
  }
  const plain = variants.filter((v) => !v.startsWith("[")).sort();
  const arb = variants.filter((v) => v.startsWith("["));
  return { prefix: `${[...plain, ...arb].join(":")}|${important}|`, group: classGroup(utility) };
}

/** Keeps the last class of each conflicting group; order of the rest is kept. */
export function mergeClasses(input: string): string {
  const parts = input.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return parts.join(" ");
  const claimed = new Set<string>();
  const kept: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const { prefix, group } = parse(parts[i]);
    if (!group) {
      // Unknown utilities stay, except an exact repeat (marker classes such as @container/x).
      if (claimed.has(`=${parts[i]}`)) continue;
      claimed.add(`=${parts[i]}`);
      kept.push(parts[i]);
      continue;
    }
    if (claimed.has(prefix + group)) continue;
    claimed.add(prefix + group);
    for (const c of CONFLICTS[group] ?? []) claimed.add(prefix + c);
    kept.push(parts[i]);
  }
  return kept.reverse().join(" ");
}
