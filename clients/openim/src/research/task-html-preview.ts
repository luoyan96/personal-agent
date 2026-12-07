const elements = new Set(
  "a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup dd del div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img kbd li main mark nav ol p pre q rp rt ruby s samp section small span strong sub sup table tbody td tfoot th thead time tr u ul var wbr".split(
    " ",
  ),
);
const staticContainers = new Map([
  ["button", "span"],
  ["details", "section"],
  ["form", "div"],
  ["summary", "p"],
]);
const discard = new Set(
  "applet audio base embed iframe link meta noembed noframes noscript object script select style template textarea title video".split(
    " ",
  ),
);
const attributes = new Set(
  "class id title lang dir alt width height colspan rowspan scope start reversed value datetime".split(
    " ",
  ),
);
const styleProperties = new Set(
  "align-content align-items align-self aspect-ratio background-color block-size border border-block border-bottom border-color border-left border-radius border-right border-style border-top border-width box-shadow box-sizing color column-gap display flex flex-basis flex-direction flex-flow flex-grow flex-shrink flex-wrap font font-family font-size font-style font-weight gap grid grid-area grid-auto-columns grid-auto-flow grid-auto-rows grid-column grid-row grid-template grid-template-areas grid-template-columns grid-template-rows height inline-size inset justify-content justify-items justify-self letter-spacing line-height list-style-position list-style-type margin margin-block margin-bottom margin-inline margin-left margin-right margin-top max-height max-width min-height min-width opacity overflow overflow-wrap overflow-x overflow-y padding padding-block padding-bottom padding-inline padding-left padding-right padding-top position row-gap text-align text-decoration text-indent text-overflow text-transform vertical-align visibility white-space width word-break z-index".split(
    " ",
  ),
);
const htmlNamespace = "http://www.w3.org/1999/xhtml";
const embeddedImage =
  /^data:image\/(?:png|gif|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i;
const nestingLimit = 96;

function copyStyles(source: CSSStyleDeclaration, target: CSSStyleDeclaration) {
  for (const property of Array.from(source)) {
    const value = source.getPropertyValue(property);
    if (styleProperties.has(property) && !/[<>\\]|\b(?:url|src)\s*\(/i.test(value)) {
      target.setProperty(property, value, source.getPropertyPriority(property));
    }
  }
}

function staticStyleRules(
  rules: CSSRuleList,
  style: CSSStyleDeclaration,
  depth = 0,
): string {
  if (depth > nestingLimit) throw Error("HTML preview CSS nesting limit");
  return Array.from(rules, (rule) => {
    if (rule instanceof CSSStyleRule && !/[<\\]/.test(rule.selectorText)) {
      style.cssText = "";
      copyStyles(rule.style, style);
      return style.length ? `${rule.selectorText}{${style.cssText}}` : "";
    }
    if (rule instanceof CSSMediaRule && !/[<\\]/.test(rule.conditionText)) {
      return `@media ${rule.conditionText}{${staticStyleRules(
        rule.cssRules,
        style,
        depth + 1,
      )}}`;
    }
    return "";
  }).join("");
}

/** Parse only in inert templates. Rebuild every retained node before the sandbox can see it. */
export function buildTaskHtmlPreview(source: string): string {
  const input = document.createElement("template");
  input.innerHTML = source;
  const output = document.createElement("template");
  const style = document.createElement("span").style;
  const stylesheet = new CSSStyleSheet();
  const styles: string[] = [];

  function append(from: Node, to: Node, depth: number) {
    if (depth > nestingLimit) throw Error("HTML preview content nesting limit");
    if (from.nodeType === Node.TEXT_NODE) {
      to.appendChild(document.createTextNode(from.textContent || ""));
      return;
    }
    if (!(from instanceof Element) || from.namespaceURI !== htmlNamespace) return;
    const tag = from.localName;
    if (tag === "style") {
      stylesheet.replaceSync(from.textContent || "");
      styles.push(staticStyleRules(stylesheet.cssRules, style));
      return;
    }
    if (discard.has(tag)) return;
    const safeTag = staticContainers.get(tag) || tag;
    if (!elements.has(safeTag)) {
      from.childNodes.forEach((child) => append(child, to, depth + 1));
      return;
    }
    const element = output.content.ownerDocument.createElement(safeTag);
    for (const { name, value, namespaceURI } of Array.from(from.attributes)) {
      if (namespaceURI) continue;
      if (attributes.has(name)) element.setAttribute(name, value);
      if (name === "src" && tag === "img" && embeddedImage.test(value)) {
        element.setAttribute("src", value);
      }
    }
    style.cssText = from.getAttribute("style") || "";
    copyStyles(style, element.style);
    from.childNodes.forEach((child) => append(child, element, depth + 1));
    to.appendChild(element);
  }

  input.content.childNodes.forEach((node) => append(node, output.content, 0));
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:clamp(16px,3.5vw,40px);font:16px/1.65 system-ui,sans-serif;color:#182127;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{overflow:auto}a{color:inherit}${styles.join(
    "",
  )}</style></head><body>${output.innerHTML}</body></html>`;
}
