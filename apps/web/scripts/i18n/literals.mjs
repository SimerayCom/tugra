// Texts written straight into a component instead of a locale file. Reads the source with the TypeScript parser the
// caller passes in, so it sees what a search for quotes cannot: text between tags, and which attribute a string is for.

const SHOWN = new Set(["placeholder", "title", "aria-label", "alt", "label", "ariaLabel", "hint", "desc", "description", "confirmLabel", "body", "sub", "subtitle", "caption", "tooltip"]);

// Names and marks that read the same in every language.
const NAMES = new Set(["Tugra", "Pro", "UTC", "HTTP", "CPU", "RAM", "OK", "ms", "SHA256:", "PostgreSQL", "MySQL", "MariaDB", "MongoDB", "PHP-FPM", "nginx", "Apache", "CloudPanel", "TCP", "UDP", "Gitea", "Forgejo", "Codeberg"]);

/** Every text of `source` a person would read in English whatever the language is: [{ line, text }]. */
export function literals(ts, file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
  const found = [];
  const add = (node, raw, sentenceOnly) => {
    const text = raw.replace(/\s+/g, " ").trim();
    if (!/[A-Za-z]{2,}/.test(text) || NAMES.has(text.replace(/^[^\w]+|[^\w:]+$/g, "")) || /^(https?:\/\/|[\w-]+-|\.\w+)$/.test(text)) return;
    // An attribute is often an example or an address ("ghcr.io", "/health"): only words in a row are a sentence.
    if (sentenceOnly && !/(^|\s)[A-Za-z]{2,}[,.:]? [a-z]{2,}(\s|[,.:…!?]|$)/.test(text)) return;
    found.push({ line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, text });
  };
  const strings = (node, sentenceOnly) => {
    if (!node) return;
    // More than one line is a sample of a file, not a text.
    if (ts.isStringLiteralLike(node)) !node.text.includes("\n") && add(node, node.text, sentenceOnly);
    else if (ts.isTemplateExpression(node)) add(node, [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join("…"), sentenceOnly);
    else if (ts.isParenthesizedExpression(node)) strings(node.expression, sentenceOnly);
    else if (ts.isConditionalExpression(node)) [node.whenTrue, node.whenFalse].forEach((n) => strings(n, sentenceOnly));
    else if (ts.isBinaryExpression(node) && ["||", "??", "&&", "+"].includes(node.operatorToken.getText(tree))) [node.left, node.right].forEach((n) => strings(n, sentenceOnly));
  };
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(tree) === "style") return;
    if (ts.isJsxText(node)) add(node, node.text, false);
    if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) strings(node.expression, true);
    if (ts.isJsxAttribute(node) && SHOWN.has(node.name.getText(tree))) strings(node.initializer && ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer, true);
    if (ts.isCallExpression(node) && /^(toast|confirm|alert)$/.test(node.expression.getText(tree))) node.arguments.slice(0, 1).forEach((a) => strings(a, true));
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
