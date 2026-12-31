var __esm = (fn, res, err) => () => {
  if (fn)
    try {
      res = fn(fn = 0);
    } catch (e) {
      err = [e];
    }
  if (err)
    throw err[0];
  return res;
};

// extension/src/page-channel.ts
var prefix = "gscbidtfuv", CH;
var init_page_channel = __esm(() => {
  CH = {
    net: `${prefix}.n`,
    captureRequest: `${prefix}.br`,
    captureReply: `${prefix}.ba`,
    headers: `${prefix}.h`,
    pageComm: `${prefix}.p`,
    sse: `${prefix}.s`,
    sseOpen: `${prefix}.so`,
    sseDone: `${prefix}.sd`,
    sseClose: `${prefix}.sc`,
    sseError: `${prefix}.se`,
    setOverrides: `${prefix}.o`,
    click: `${prefix}.c`,
    clickAck: `${prefix}.ca`,
    fileDrop: `${prefix}.d`,
    fileDropAck: `${prefix}.da`,
    stageFile: `${prefix}.f`,
    stageFileAck: `${prefix}.fa`,
    canvasLog: `${prefix}.cl`,
    canvasObject: `${prefix}.co`,
    netHello: `${prefix}.nh`,
    pageHello: `${prefix}.ph`,
    canvasHello: `${prefix}.ch`,
    mask: `${prefix}.m`,
    act: `${prefix}.a`,
    keepalive: `${prefix}.k`,
    canvasObserver: `${prefix}.ob`,
    ttPolicy: `${prefix}.t`,
    dialog: `${prefix}.dg`,
    dialogOff: `${prefix}.dx`
  };
});

// extension/src/content/sensitive.ts
function leftSite(checked, at = { href: location.href, origin: self.origin, top: window.top === window }) {
  if (typeof checked !== "string")
    return false;
  let host = "";
  try {
    host = new URL(at.top ? at.href : at.origin).hostname;
  } catch {}
  return (host || at.href) !== checked;
}
function markSensitive(el) {
  sensitiveElements.add(el);
}
function hasCredentialToken(autocomplete) {
  return (autocomplete || "").toLowerCase().split(/\s+/).some((token) => CREDENTIAL_AUTOCOMPLETE.has(token));
}
function isCredentialField(node) {
  if (node.tagName === "INPUT" && node.type === "password")
    return true;
  if (node.tagName !== "INPUT" && node.tagName !== "TEXTAREA")
    return false;
  return hasCredentialToken(node.getAttribute("autocomplete"));
}
function isSensitive(el) {
  for (let node = el;node; node = node.parentElement || node.getRootNode().host || null) {
    if (isCredentialField(node))
      markSensitive(node);
    if (sensitiveElements.has(node))
      return true;
  }
  return false;
}
function watchCredentialReveals(root) {
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (!(record.target instanceof Element))
        continue;
      const wasCredential = record.attributeName === "type" ? record.target.tagName === "INPUT" && record.oldValue?.toLowerCase() === "password" : hasCredentialToken(record.oldValue) && (record.target.tagName === "INPUT" || record.target.tagName === "TEXTAREA");
      if (wasCredential)
        markSensitive(record.target);
    }
  });
  observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["type", "autocomplete"], attributeOldValue: true });
  return observer;
}
function isReadOnlyTextBox(el) {
  return el.tagName === "TEXTAREA" && (el.readOnly || el.getAttribute("aria-readonly") === "true");
}
function textBoxVisible(box) {
  const rect = box.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0)
    return false;
  if (box.checkVisibility?.({ opacityProperty: true, checkOpacity: true, visibilityProperty: true }) === false)
    return false;
  const own = getComputedStyle(box).visibility;
  if (own === "hidden" || own === "collapse")
    return false;
  for (let el = box;el; el = el.assignedSlot ?? el.parentElement ?? el.getRootNode().host) {
    if (el.tagName === "DETAILS" && !el.hasAttribute("open") && !el.querySelector(":scope > summary")?.contains(box))
      return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.getPropertyValue("content-visibility") === "hidden" || style.opacity === "0")
      return false;
  }
  return true;
}
function safeValue(el) {
  if (isReadOnlyTextBox(el) && !textBoxVisible(el))
    return "";
  const value = String(el.value || "");
  const sensitive = isSensitive(el);
  return value && sensitive ? SECURE_MASK : value;
}
function redactSensitiveText(text, root) {
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    if (!isSensitive(el))
      continue;
    for (const value of [el.textContent, el.innerText]) {
      if (value)
        text = text.replaceAll(value, SECURE_MASK);
    }
  }
  return text;
}
function hiddenByStyle(el) {
  const style = getComputedStyle(el);
  return style.display === "none" || style.visibility === "hidden";
}
function walkRenderedText(root) {
  const parts = [];
  const walk = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE)
      return;
    const el = node;
    if (NON_RENDERED_TAGS.has(el.tagName) || hiddenByStyle(el))
      return;
    for (const child of Array.from(el.childNodes))
      walk(child);
  };
  walk(root);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}
function renderedText(el) {
  const rendered = el.innerText;
  if (rendered && rendered.trim())
    return rendered;
  return walkRenderedText(el);
}
function safeText(el, rendered = false) {
  const text = rendered ? renderedText(el) : el.textContent || "";
  if (isSensitive(el))
    return text ? SECURE_MASK : "";
  return redactSensitiveText(text, el);
}
function safeHtml(el) {
  const clone = el.cloneNode(true);
  const originals = [el, ...Array.from(el.querySelectorAll("*"))];
  const copies = [clone, ...Array.from(clone.querySelectorAll("*"))];
  for (let i = 0;i < originals.length; i++) {
    const original = originals[i], copy = copies[i];
    if (!isSensitive(original))
      continue;
    if (copy.hasAttribute("value"))
      copy.setAttribute("value", copy.getAttribute("value") ? SECURE_MASK : "");
    if (original.tagName !== "INPUT" && (original.textContent || original.value))
      copy.textContent = SECURE_MASK;
  }
  return clone.outerHTML;
}
var globals, sensitiveElements, CREDENTIAL_AUTOCOMPLETE, SECURE_MASK = "***SECURE***", NON_RENDERED_TAGS;
var init_sensitive = __esm(() => {
  globals = globalThis;
  sensitiveElements = globals.__interceptor_sensitiveElements ??= new WeakSet;
  CREDENTIAL_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"]);
  NON_RENDERED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
});

// extension/src/content/ref-registry.ts
function getOrAssignRef(el) {
  const existing = elementToRef.get(el);
  if (existing) {
    const ref = refRegistry.get(existing);
    const live = ref?.deref();
    if (live === el)
      return existing;
    if (!live) {
      refRegistry.set(existing, new WeakRef(el));
      return existing;
    }
    refRegistry.set(existing, new WeakRef(el));
    return existing;
  }
  const refId = `e${refIdCounter.value++}`;
  refRegistry.set(refId, new WeakRef(el));
  elementToRef.set(el, refId);
  return refId;
}
function resolveRef(refId) {
  const bare = /^\[(e\d+)(?:\]|\|)/.exec(refId)?.[1] ?? refId;
  const ref = refRegistry.get(bare);
  if (!ref)
    return null;
  const el = ref.deref();
  return el && el.isConnected ? el : null;
}
function pruneStaleRefs() {
  for (const [id, ref] of refRegistry) {
    const el = ref.deref();
    if (!el || !el.isConnected)
      refRegistry.delete(id);
  }
}
var g, refRegistry, elementToRef, refIdCounter;
var init_ref_registry = __esm(() => {
  g = globalThis;
  refRegistry = g.__interceptor_refRegistry ?? (g.__interceptor_refRegistry = new Map);
  elementToRef = g.__interceptor_elementToRef ?? (g.__interceptor_elementToRef = new WeakMap);
  refIdCounter = g.__interceptor_nextRefId ?? (g.__interceptor_nextRefId = { value: 1 });
});

// extension/src/content/element-tree.ts
function buildSelector(el) {
  if (el.id)
    return `#${CSS.escape(el.id)}`;
  const parts = [];
  let current = el;
  while (current && current !== document.body) {
    let selector = current.tagName.toLowerCase();
    if (current.id) {
      parts.unshift(`#${CSS.escape(current.id)}`);
      break;
    }
    const parent = current.parentElement;
    if (parent) {
      const currentTagName = current.tagName;
      const siblings = Array.from(parent.children).filter((c) => c.tagName === currentTagName);
      if (siblings.length > 1) {
        const idx = siblings.indexOf(current) + 1;
        selector += `:nth-of-type(${idx})`;
      }
    }
    parts.unshift(selector);
    current = parent;
  }
  return parts.join(" > ");
}
function cleanQuery(query) {
  if (!query)
    return "";
  const kept = query.split("&").filter((pair) => pair && !TRACKING_PARAM.test(pair.split("=", 1)[0]));
  const joined = kept.join("&");
  return joined.length > TREE_QUERY_CHARS ? `${joined.slice(0, TREE_QUERY_CHARS)}…` : joined;
}
function shortHref(raw, origin) {
  let out = raw;
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//");
  if (absolute) {
    let url = null;
    try {
      url = new URL(raw, origin);
    } catch {}
    if (url && (url.protocol === "http:" || url.protocol === "https:")) {
      const query = cleanQuery(url.search.slice(1));
      const tail = `${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
      out = url.origin === origin ? tail : `${url.origin}${tail}`;
    }
  } else {
    const hashAt = raw.indexOf("#");
    const hash = hashAt === -1 ? "" : raw.slice(hashAt);
    const beforeHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
    const queryAt = beforeHash.indexOf("?");
    if (queryAt !== -1) {
      const query = cleanQuery(beforeHash.slice(queryAt + 1));
      out = `${beforeHash.slice(0, queryAt)}${query ? `?${query}` : ""}${hash}`;
    }
  }
  return out.length > TREE_HREF_CHARS ? `${out.slice(0, TREE_HREF_CHARS)}…` : out;
}
function getRelevantAttrs(el) {
  return relevantAttrList(el).join(" ");
}
function relevantAttrList(el) {
  const attrs = [];
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute("role");
  if (role)
    attrs.push(`role="${role}"`);
  if (tag === "a") {
    const href = el.getAttribute("href");
    if (href)
      attrs.push(`href="${shortHref(href, globalThis.location?.origin ?? "")}"`);
  }
  if (tag === "input") {
    const type = el.getAttribute("type");
    if (type)
      attrs.push(`type="${type}"`);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder)
      attrs.push(`placeholder="${placeholder}"`);
    const value = safeValue(el);
    if (value)
      attrs.push(`value="${value.slice(0, 40)}"`);
    if (el.checked)
      attrs.push("checked");
    if (el.disabled)
      attrs.push("disabled");
  }
  if (tag === "select" || tag === "textarea") {
    const value = safeValue(el);
    if (value)
      attrs.push(`value="${value.slice(0, 40)}"`);
  }
  if (tag === "img") {
    const src = el.getAttribute("src");
    if (src)
      attrs.push(`src="${src.slice(0, 60)}"`);
    const alt = el.getAttribute("alt");
    if (alt)
      attrs.push(`alt="${alt.slice(0, 40)}"`);
  }
  const expanded = el.getAttribute("aria-expanded");
  if (expanded)
    attrs.push(`expanded=${expanded}`);
  const pressed = el.getAttribute("aria-pressed");
  if (pressed)
    attrs.push(`pressed=${pressed}`);
  const selected = el.getAttribute("aria-selected");
  if (selected === "true")
    attrs.push("selected");
  const ariaChecked = tag === "input" ? null : el.getAttribute("aria-checked");
  if (ariaChecked)
    attrs.push(`checked=${ariaChecked.slice(0, 20)}`);
  const current = el.getAttribute("aria-current");
  if (current && current !== "false")
    attrs.push(`current=${current.slice(0, 20)}`);
  const valuenow = el.getAttribute("aria-valuenow");
  if (valuenow)
    attrs.push(`valuenow=${valuenow.slice(0, 20)}`);
  const ariaHidden = el.getAttribute("aria-hidden");
  if (ariaHidden === "true")
    attrs.push("aria-hidden");
  if ((el.ariaDisabled === "true" || el.disabled) && !attrs.includes("disabled"))
    attrs.push("disabled");
  const live = el.getAttribute("aria-live");
  if (live && live !== "off")
    attrs.push(`live="${live}"`);
  const required = el.getAttribute("aria-required") || (el.hasAttribute("required") ? "true" : null);
  if (required === "true")
    attrs.push("required");
  const invalid = el.getAttribute("aria-invalid");
  if (invalid === "true")
    attrs.push("invalid");
  return attrs;
}
function hasOwnPointerCursor(cursor, parentCursor) {
  return cursor === "pointer" && parentCursor !== "pointer";
}
function getStyleBundle(el) {
  const cs = getComputedStyle(el);
  const parts = [];
  for (const prop of STYLE_BUNDLE_PROPS) {
    const cssName = prop === "backgroundColor" ? "background-color" : prop === "fontSize" ? "font-size" : prop === "fontWeight" ? "font-weight" : prop;
    const v = cs.getPropertyValue(cssName);
    if (!v)
      continue;
    const trimmed = (v.length > 40 ? v.slice(0, 40) : v).replace(/\s+/g, " ").trim();
    parts.push(`${prop}=${trimmed.includes(" ") ? `'${trimmed}'` : trimmed}`);
  }
  return parts.join(" ");
}
function buildElementTree(elements) {
  return elements.map((e) => {
    const shown = displayRoleName(e.element, getEffectiveRole(e.element) || e.tag, e.text || "");
    const name = shown.name ? ` "${shown.name}"` : "";
    const attrStr = e.attrs ? ` ${e.attrs}` : "";
    return `[${e.refId}] ${shown.role}${name}${attrStr}`;
  }).join(`
`);
}
var TREE_HREF_CHARS = 300, TREE_QUERY_CHARS = 80, TRACKING_PARAM, STYLE_BUNDLE_PROPS;
var init_element_tree = __esm(() => {
  init_sensitive();
  init_a11y_tree();
  TRACKING_PARAM = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi)$/i;
  STYLE_BUNDLE_PROPS = [
    "display",
    "visibility",
    "color",
    "backgroundColor",
    "fontSize",
    "fontWeight",
    "cursor",
    "opacity"
  ];
});

// extension/src/content/element-discovery.ts
function getShadowRoot(el) {
  if (el.shadowRoot)
    return el.shadowRoot;
  try {
    if (typeof chrome !== "undefined" && chrome.dom?.openOrClosedShadowRoot) {
      return chrome.dom.openOrClosedShadowRoot(el);
    }
  } catch {}
  return null;
}
function walkWithShadow(root, callback) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    const el = node;
    callback(el);
    const shadow = getShadowRoot(el);
    if (shadow)
      walkWithShadow(shadow, callback);
    node = walker.nextNode();
  }
}
function isVisible(el, style = getComputedStyle(el)) {
  if (style.visibility === "hidden" || style.display === "none")
    return false;
  if (isReadOnlyTextBox(el) && !textBoxVisible(el))
    return false;
  const pos = style.position;
  if (pos !== "fixed" && pos !== "sticky") {
    if (!el.offsetParent && el.tagName !== "BODY")
      return false;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0)
    return false;
  return true;
}
function isInteractive(el, tags, roles, style = getComputedStyle(el)) {
  if (tags.has(el.tagName))
    return true;
  const role = el.getAttribute("role");
  if (role && roles.has(role))
    return true;
  if (el.hasAttribute("onclick"))
    return true;
  if (el.getAttribute("contenteditable") === "true")
    return true;
  if (el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1")
    return true;
  if (el.namespaceURI === "http://www.w3.org/2000/svg") {
    const svgTag = el.tagName.toLowerCase();
    if (svgTag === "a" && (el.hasAttribute("href") || el.getAttributeNS("http://www.w3.org/1999/xlink", "href")))
      return true;
    if (el.hasAttribute("onclick") || el.hasAttribute("tabindex"))
      return true;
    if (role && roles.has(role))
      return true;
    if (style.cursor === "pointer")
      return true;
  }
  if (style.cursor === "pointer" && el.tagName !== "BODY" && el.tagName !== "HTML") {
    const parent = el.parentElement;
    const parentCursor = parent ? getComputedStyle(parent).cursor : null;
    if (hasOwnPointerCursor(style.cursor, parentCursor))
      return true;
  }
  return false;
}
function assignInteractiveRefs() {
  if (!document.body)
    return;
  walkWithShadow(document.body, (el) => {
    const style = getComputedStyle(el);
    if (!isInteractive(el, INTERACTIVE_TAGS, INTERACTIVE_ROLES, style) || !isVisible(el, style))
      return;
    getOrAssignRef(el);
  });
}
function getInteractiveElements() {
  selectorMap.clear();
  nextIndex = 0;
  pruneStaleRefs();
  const results = [];
  walkWithShadow(document.body, (el) => {
    const style = getComputedStyle(el);
    if (isInteractive(el, INTERACTIVE_TAGS, INTERACTIVE_ROLES, style) && isVisible(el, style)) {
      const idx = nextIndex++;
      const selector = buildSelector(el);
      selectorMap.set(idx, selector);
      const refId = getOrAssignRef(el);
      const tag = el.tagName.toLowerCase();
      const text = getAccessibleName(el);
      const attrs = getRelevantAttrs(el);
      results.push({ index: idx, refId, element: el, selector, tag, text, attrs });
    }
  });
  return results;
}
var selectorMap, nextIndex = 0, INTERACTIVE_TAGS, INTERACTIVE_ROLES;
var init_element_discovery = __esm(() => {
  init_ref_registry();
  init_a11y_tree();
  init_element_tree();
  init_sensitive();
  selectorMap = new Map;
  INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "DETAILS", "SUMMARY"]);
  INTERACTIVE_ROLES = new Set(["button", "link", "tab", "menuitem", "checkbox", "radio", "switch", "textbox", "combobox", "listbox", "option", "slider"]);
});

// extension/src/content/a11y-tree.ts
function isUploadTarget(el, maxDepth = 3) {
  if (el instanceof HTMLInputElement && el.type === "file")
    return true;
  let frontier = [el];
  for (let d = 0;d < maxDepth && frontier.length; d++) {
    const next = [];
    for (const node of frontier) {
      for (const child of Array.from(node.children)) {
        if (child instanceof HTMLInputElement && child.type === "file")
          return true;
        next.push(child);
      }
    }
    frontier = next;
  }
  return false;
}
function shouldDescendDespiteZeroArea(display, position) {
  return position === "fixed" || position === "absolute" || display === "inline";
}
function getEffectiveRole(el, style) {
  const explicit = el.getAttribute("role");
  if (explicit)
    return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === "a" && el.hasAttribute("href"))
    return "link";
  if (tag === "button" || tag === "summary")
    return "button";
  if (tag === "select")
    return "combobox";
  if (tag === "textarea")
    return "textbox";
  if (tag === "nav")
    return "navigation";
  if (tag === "main")
    return "main";
  if (tag === "aside")
    return "complementary";
  if (tag === "form")
    return "form";
  if (tag === "img")
    return "img";
  if (tag === "details")
    return "group";
  if (tag === "ul" || tag === "ol")
    return "list";
  if (tag === "li")
    return "listitem";
  if (tag === "table")
    return "table";
  if (tag === "tr")
    return "row";
  if (tag === "td")
    return "cell";
  if (tag === "th")
    return "columnheader";
  if (/^h[1-6]$/.test(tag))
    return "heading";
  if (tag === "header") {
    if (!el.closest("article, section"))
      return "banner";
  }
  if (tag === "footer") {
    if (!el.closest("article, section"))
      return "contentinfo";
  }
  if (tag === "section") {
    const name = el.getAttribute("aria-label") || el.getAttribute("aria-labelledby");
    if (name)
      return "region";
  }
  if (el.namespaceURI === "http://www.w3.org/2000/svg") {
    if (tag === "a")
      return "link";
    if (el.hasAttribute("onclick") || (style ?? getComputedStyle(el)).cursor === "pointer")
      return "button";
    return "img";
  }
  if (tag === "input") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    const inputRoles = {
      checkbox: "checkbox",
      radio: "radio",
      range: "slider",
      search: "searchbox",
      email: "textbox",
      tel: "textbox",
      url: "textbox",
      number: "spinbutton",
      text: "textbox",
      password: "textbox"
    };
    return inputRoles[type] || "textbox";
  }
  return "";
}
function lineName(name) {
  return name.replace(/\s+/g, " ").trim();
}
function displayRoleName(el, role, name) {
  if (el.tagName === "INPUT") {
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (BUTTON_INPUT_TYPES.has(type)) {
      const fallback = type === "reset" ? "Reset" : type === "button" ? "" : "Submit";
      return { role: "button", name: lineName(name || safeValue(el) || el.getAttribute("alt") || fallback) };
    }
  }
  return { role, name: lineName(name) };
}
function buttonText(el) {
  if (!el.childElementCount || isSensitive(el))
    return safeText(el);
  let text = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE)
      text += node.textContent;
    if (!(node instanceof Element))
      continue;
    if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true" || node.matches("script,style,template,noscript"))
      continue;
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.getPropertyValue("content-visibility") === "hidden")
      continue;
    const content = node.tagName === "IMG" ? node.getAttribute("alt") || "" : buttonText(node);
    const separate = node.tagName === "BR" || style.display && !style.display.startsWith("inline") && style.display !== "contents";
    text += separate ? ` ${content} ` : content;
  }
  return text;
}
function getAccessibleName(el) {
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel && ariaLabel.trim())
    return ariaLabel.trim();
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const parts = labelledBy.split(/\s+/).map((id) => {
      const ref = document.getElementById(id);
      return ref ? (ref.textContent || "").trim() : "";
    }).filter(Boolean);
    if (parts.length)
      return parts.join(" ");
  }
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    const id = el.getAttribute("id");
    if (id) {
      const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (label && (label.textContent || "").trim())
        return (label.textContent || "").trim();
    }
    const parentLabel = el.closest("label");
    if (parentLabel && (parentLabel.textContent || "").trim())
      return (parentLabel.textContent || "").trim();
  }
  if (tag === "IMG") {
    const alt = el.getAttribute("alt");
    if (alt && alt.trim())
      return alt.trim();
  }
  const title = el.getAttribute("title");
  if (tag === "BUTTON" || tag === "SUMMARY" || el.getAttribute("role") === "button") {
    return lineName(buttonText(el)) || title?.trim() || "";
  }
  if (title && title.trim())
    return title.trim();
  if (tag === "DETAILS") {
    const summary = el.querySelector(":scope > summary");
    return summary ? safeText(summary).trim().slice(0, 80) : "";
  }
  return safeText(el).trim().slice(0, 80);
}
function compactAttrClause(attrs) {
  let out = "";
  for (const m of attrs.filter((a) => a.includes('="')).join(" ").matchAll(/(\S+?)="([^"]*)"/g))
    out += `|${m[1]}=${m[2]}`;
  for (const state of attrs)
    if (!state.includes('="'))
      out += `|${state}`;
  return out;
}
function firstShowing(hidden) {
  const walker = document.createTreeWalker(hidden, NodeFilter.SHOW_ELEMENT);
  for (let el = walker.nextNode();el; el = walker.nextNode()) {
    if (getComputedStyle(el).visibility === "visible" || (el.localName.includes("-") ? getShadowRoot(el) : el.shadowRoot))
      return el;
  }
  return;
}
function buildA11yTree(root, depth, maxDepth, filter, includeStyle = false, format = "verbose", opts = {}) {
  if (depth > maxDepth)
    return "";
  const lines = [];
  const compact = format === "compact";
  const viewH = globalThis.innerHeight || document.documentElement.clientHeight || 0;
  const viewW = globalThis.innerWidth || document.documentElement.clientWidth || 0;
  let above = 0, below = 0, aside = 0;
  const screen = { top: 0, bottom: viewH, left: 0, right: viewW };
  const placement = (el, clip) => {
    if (!opts.viewport)
      return "in";
    const r = el.getBoundingClientRect();
    if (r.bottom <= clip.top)
      return "above";
    if (r.top >= clip.bottom)
      return "below";
    if (r.right <= clip.left || r.left >= clip.right)
      return "aside";
    if (clip.bottom <= clip.top || clip.right <= clip.left)
      return r.top >= viewH ? "below" : r.bottom <= 0 ? "above" : "aside";
    return "in";
  };
  const innerClip = (el, style, clip) => {
    if (!opts.viewport || !style)
      return clip;
    const clipsY = !!style.overflowY && style.overflowY !== "visible", clipsX = !!style.overflowX && style.overflowX !== "visible";
    if (!clipsX && !clipsY)
      return clip;
    const r = el.getBoundingClientRect();
    return {
      top: clipsY ? Math.max(clip.top, r.top) : clip.top,
      bottom: clipsY ? Math.min(clip.bottom, r.bottom) : clip.bottom,
      left: clipsX ? Math.max(clip.left, r.left) : clip.left,
      right: clipsX ? Math.min(clip.right, r.right) : clip.right
    };
  };
  let showing;
  const showsInside = (hidden) => {
    if (getShadowRoot(hidden))
      return true;
    if (!hidden.firstElementChild)
      return false;
    const at = showing ? hidden.compareDocumentPosition(showing) : 0;
    if (at & Node.DOCUMENT_POSITION_FOLLOWING && !(at & Node.DOCUMENT_POSITION_DISCONNECTED))
      return (at & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0;
    const found = firstShowing(hidden);
    showing = found ?? showing;
    return !!found;
  };
  function walk(el, d, clip = screen, absClip = screen) {
    if (d > maxDepth)
      return;
    const style = el.tagName === "BODY" ? null : getComputedStyle(el);
    const selfVisible = el.tagName === "BODY" || isVisible(el, style);
    if (!selfVisible) {
      if (style.display === "none")
        return;
      if (style.visibility === "hidden" ? !showsInside(el) : !shouldDescendDespiteZeroArea(style.display, style.position))
        return;
    }
    const role = getEffectiveRole(el, style ?? undefined);
    const tag = el.tagName.toLowerCase();
    const isLandmark = LANDMARK_ROLES.has(role) || LANDMARK_TAGS.has(el.tagName);
    const isHeading = /^h[1-6]$/.test(tag) || role === "heading";
    const isInteractiveEl = isInteractive(el, INTERACTIVE_TAGS, INTERACTIVE_ROLES, style ?? undefined);
    const prefix = compact ? ">".repeat(d) : "  ".repeat(d);
    const own = !opts.viewport ? clip : style?.position === "fixed" ? screen : style?.position === "absolute" ? absClip : clip;
    if (selfVisible && isLandmark && !isInteractiveEl && placement(el, own) === "in") {
      const rawName = getAccessibleName(el);
      const hasName = !!rawName && rawName !== (el.textContent || "").trim().slice(0, 80);
      const name = lineName(rawName);
      if (compact) {
        lines.push(`${prefix}${role || tag}${hasName ? `|${name}` : ""}`);
      } else {
        const nameStr = hasName ? ` "${name}"` : "";
        lines.push(`${prefix}${role || tag}${nameStr}`);
      }
    }
    const where = selfVisible && isInteractiveEl ? placement(el, own) : "in";
    if (where === "above")
      above++;
    else if (where === "below")
      below++;
    else if (where === "aside")
      aside++;
    if (selfVisible && isHeading && filter === "all" && placement(el, own) === "in") {
      const name = lineName(getAccessibleName(el));
      if (compact) {
        lines.push(`${prefix}heading|${name}`);
      } else {
        lines.push(`${prefix}heading "${name}"`);
      }
    }
    if (selfVisible && isInteractiveEl && where === "in") {
      const refId = getOrAssignRef(el);
      const shown = displayRoleName(el, role || tag, getAccessibleName(el));
      const name = shown.name;
      const attrs = relevantAttrList(el);
      const styleBundle = includeStyle ? getStyleBundle(el) : "";
      const uploadable = isUploadTarget(el);
      if (compact) {
        const nameClause = name ? `|${name}` : "";
        const attrClause = compactAttrClause(attrs);
        const styleClause = styleBundle ? `|style={${styleBundle}}` : "";
        const uploadClause = uploadable ? "|upload" : "";
        lines.push(`${prefix}[${refId}|${shown.role}${nameClause}${attrClause}${styleClause}${uploadClause}]`);
      } else {
        const nameStr = name ? ` "${name}"` : "";
        const attrStr = attrs.length ? ` ${attrs.join(" ")}` : "";
        const styleStr = styleBundle ? ` style="${styleBundle}"` : "";
        const uploadStr = uploadable ? ` upload="interceptor upload ${refId} <path>"` : "";
        lines.push(`${prefix}[${refId}] ${shown.role}${nameStr}${attrStr}${styleStr}${uploadStr}`);
      }
    }
    const inner = innerClip(el, style, own);
    const innerAbs = style?.position && style.position !== "static" ? inner : absClip;
    const shadow = getShadowRoot(el);
    if (shadow) {
      const shadowPrefix = compact ? ">".repeat(d + 1) : `${prefix}  `;
      const at = lines.push(`${shadowPrefix}shadow-root`);
      for (const child of Array.from(shadow.children)) {
        walk(child, d + 2, inner, innerAbs);
      }
      if (style?.visibility === "hidden" && lines.length === at)
        lines.pop();
    }
    for (const child of Array.from(el.children)) {
      walk(child, isLandmark && selfVisible ? d + 1 : d, inner, innerAbs);
    }
  }
  walk(root, depth);
  if (opts.viewport)
    lines.push(viewportNote(above, below, aside));
  return lines.join(`
`);
}
function viewportNote(above, below, aside) {
  const parts = [`${above} above`, `${below} below`];
  if (aside)
    parts.push(`${aside} beside`);
  return `(viewport only: ${parts.join(", ")} the visible area; scroll, or drop --viewport for the whole page)`;
}
var LANDMARK_ROLES, LANDMARK_TAGS, BUTTON_INPUT_TYPES;
var init_a11y_tree = __esm(() => {
  init_sensitive();
  init_element_discovery();
  init_ref_registry();
  init_element_tree();
  LANDMARK_ROLES = new Set(["banner", "navigation", "main", "complementary", "contentinfo", "search", "form", "region"]);
  LANDMARK_TAGS = new Set(["NAV", "MAIN", "ASIDE", "HEADER", "FOOTER", "FORM", "SECTION"]);
  BUTTON_INPUT_TYPES = new Set(["submit", "button", "reset", "image"]);
});

// extension/src/content/deep-query.ts
function collectRoots(root = document) {
  const roots = [root];
  for (let i = 0;i < roots.length && roots.length < MAX_ROOTS; i++) {
    const current = roots[i];
    let hosts;
    try {
      hosts = Array.from(current.querySelectorAll("*"));
    } catch {
      continue;
    }
    for (const host of hosts) {
      const shadow = getShadowRoot(host);
      if (shadow) {
        roots.push(shadow);
        if (roots.length >= MAX_ROOTS)
          break;
      }
    }
  }
  return roots;
}
function queryAllDeep(selector, root = document) {
  const direct = Array.from(root.querySelectorAll(selector));
  const roots = collectRoots(root);
  if (roots.length === 1)
    return direct;
  const seen = new Set(direct);
  const out = [...direct];
  for (let i = 1;i < roots.length; i++) {
    let matches;
    try {
      matches = Array.from(roots[i].querySelectorAll(selector));
    } catch {
      continue;
    }
    for (const el of matches) {
      if (seen.has(el))
        continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}
function queryOneDeep(selector, root = document) {
  const direct = root.querySelector(selector);
  if (direct)
    return direct;
  const roots = collectRoots(root);
  for (let i = 1;i < roots.length; i++) {
    let match;
    try {
      match = roots[i].querySelector(selector);
    } catch {
      continue;
    }
    if (match)
      return match;
  }
  return null;
}
var MAX_ROOTS = 2000;
var init_deep_query = __esm(() => {
  init_element_discovery();
});

// extension/src/content/input-simulation.ts
function staleElementError(action, verb) {
  const label = String(action.ref ?? action.index ?? "unknown");
  return {
    success: false,
    error: `stale element [${label}] — it is no longer in the DOM, so nothing was ${verb}. Run 'interceptor read' for fresh refs.`,
    delivered: false
  };
}
function resolveElement(indexOrRef, ref) {
  if (ref) {
    return resolveRef(ref);
  }
  if (indexOrRef === undefined)
    return null;
  const selector = selectorMap.get(indexOrRef);
  if (!selector)
    return null;
  const el = document.querySelector(selector);
  if (!el)
    return null;
  if (!isVisible(el))
    return null;
  return el;
}
function resolveElementOrSelector(action) {
  const el = resolveElement(action.index, action.ref);
  if (el)
    return el;
  return action.selector ? queryOneDeep(String(action.selector)) : null;
}
function scrollIntoViewIfNeeded(el) {
  const rect = el.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom > window.innerHeight) {
    el.scrollIntoView({ block: "center", behavior: "instant" });
  }
}
function dispatchClickSequence(el, atX, atY) {
  const rect = el.getBoundingClientRect();
  const x = atX !== undefined ? rect.left + atX : rect.left + rect.width / 2;
  const y = atY !== undefined ? rect.top + atY : rect.top + rect.height / 2;
  let acked = false;
  const onAck = () => {
    acked = true;
  };
  el.addEventListener(CH.clickAck, onAck, true);
  try {
    el.dispatchEvent(new CustomEvent(CH.click, { bubbles: true, detail: { x, y } }));
  } finally {
    el.removeEventListener(CH.clickAck, onAck, true);
  }
  if (acked)
    return;
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 };
  el.dispatchEvent(new PointerEvent("pointerover", opts));
  el.dispatchEvent(new MouseEvent("mouseover", opts));
  el.dispatchEvent(new PointerEvent("pointerdown", opts));
  el.dispatchEvent(new MouseEvent("mousedown", opts));
  if (el.focus)
    el.focus();
  el.dispatchEvent(new PointerEvent("pointerup", opts));
  el.dispatchEvent(new MouseEvent("mouseup", opts));
  el.dispatchEvent(new MouseEvent("click", opts));
}
function dispatchHoverSequence(el) {
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y };
  el.dispatchEvent(new PointerEvent("pointerover", opts));
  el.dispatchEvent(new MouseEvent("mouseover", opts));
  el.dispatchEvent(new PointerEvent("pointermove", opts));
  el.dispatchEvent(new MouseEvent("mousemove", opts));
}
function getKeyCode(key) {
  if (KEY_CODES[key])
    return KEY_CODES[key];
  if (key.length === 1 && key >= "0" && key <= "9")
    return `Digit${key}`;
  if (key.length === 1 && /^[a-zA-Z]$/.test(key))
    return `Key${key.toUpperCase()}`;
  return KEY_CODES[key] || `Key${key.toUpperCase()}`;
}
function getLegacyKeyCode(key) {
  const named = LEGACY_KEY_CODES[key];
  if (named !== undefined)
    return named;
  if (key.length !== 1)
    return 0;
  return key.toUpperCase().charCodeAt(0);
}
function withLegacyCodes(event, keyCode, charCode) {
  for (const [name, value] of [["keyCode", keyCode], ["which", keyCode], ["charCode", charCode]]) {
    try {
      Object.defineProperty(event, name, { get: () => value, configurable: true });
    } catch {}
  }
  return event;
}
function producesKeypress(key) {
  return key === "Enter" || key === "Space" || key.length === 1;
}
function dispatchKeySequence(target, combo) {
  const parts = combo.split("+");
  const modifiers = {
    ctrlKey: parts.includes("Control"),
    shiftKey: parts.includes("Shift"),
    altKey: parts.includes("Alt"),
    metaKey: parts.includes("Meta")
  };
  const raw = parts[parts.length - 1];
  const key = modifiers.shiftKey && /^[a-z]$/.test(raw) ? raw.toUpperCase() : raw;
  const code = getKeyCode(key);
  const legacy = getLegacyKeyCode(key);
  const base = { key, code, bubbles: true, cancelable: true, ...modifiers };
  const fire = (type, keyCode, charCode) => target.dispatchEvent(withLegacyCodes(new KeyboardEvent(type, { ...base, keyCode, charCode, which: charCode || keyCode }), keyCode, charCode));
  let notCancelled = fire("keydown", legacy, 0);
  if (notCancelled && producesKeypress(key)) {
    const charCode = key === "Enter" ? 13 : key === "Space" ? 32 : key.charCodeAt(0);
    notCancelled = fire("keypress", charCode, charCode);
  }
  fire("keyup", legacy, 0);
  return notCancelled;
}
function waitForMutation(timeoutMs) {
  return new Promise((resolve) => {
    let resolved = false;
    const observer = new MutationObserver(() => {
      if (!resolved) {
        resolved = true;
        observer.disconnect();
        resolve(true);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        observer.disconnect();
        resolve(false);
      }
    }, timeoutMs);
  });
}
function waitForElement(selector, timeout) {
  return new Promise((resolve) => {
    const existing = queryOneDeep(selector);
    if (existing) {
      resolve(existing);
      return;
    }
    let done = false;
    const finish = (el) => {
      if (done)
        return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      observer.disconnect();
      resolve(el);
    };
    const check = () => {
      const el = queryOneDeep(selector);
      if (el)
        finish(el);
    };
    const timer = setTimeout(() => finish(null), timeout);
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    const poll = setInterval(check, 250);
  });
}
function waitForDomStable(debounceMs = 200, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let mutationCount = 0;
    let debounceTimer = null;
    const hardTimeout = setTimeout(() => {
      observer.disconnect();
      if (debounceTimer)
        clearTimeout(debounceTimer);
      resolve({ stable: false, elapsed: Date.now() - start, mutations: mutationCount });
    }, timeoutMs);
    const observer = new MutationObserver(() => {
      mutationCount++;
      if (debounceTimer)
        clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        observer.disconnect();
        clearTimeout(hardTimeout);
        resolve({ stable: true, elapsed: Date.now() - start, mutations: mutationCount });
      }, debounceMs);
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    debounceTimer = setTimeout(() => {
      observer.disconnect();
      clearTimeout(hardTimeout);
      resolve({ stable: true, elapsed: Date.now() - start, mutations: mutationCount });
    }, debounceMs);
  });
}
var KEY_CODES, LEGACY_KEY_CODES;
var init_input_simulation = __esm(() => {
  init_page_channel();
  init_ref_registry();
  init_element_discovery();
  init_element_discovery();
  init_deep_query();
  KEY_CODES = {
    Enter: "Enter",
    Tab: "Tab",
    Escape: "Escape",
    Backspace: "Backspace",
    Space: "Space",
    Delete: "Delete",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    ArrowUp: "ArrowUp",
    ArrowDown: "ArrowDown",
    ArrowLeft: "ArrowLeft",
    ArrowRight: "ArrowRight",
    F1: "F1",
    F2: "F2",
    F3: "F3",
    F4: "F4",
    F5: "F5",
    F6: "F6",
    F7: "F7",
    F8: "F8",
    F9: "F9",
    F10: "F10",
    F11: "F11",
    F12: "F12"
  };
  LEGACY_KEY_CODES = {
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    Shift: 16,
    Control: 17,
    Alt: 18,
    Escape: 27,
    Space: 32,
    " ": 32,
    PageUp: 33,
    PageDown: 34,
    End: 35,
    Home: 36,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    Delete: 46,
    Meta: 91,
    F1: 112,
    F2: 113,
    F3: 114,
    F4: 115,
    F5: 116,
    F6: 117,
    F7: 118,
    F8: 119,
    F9: 120,
    F10: 121,
    F11: 122,
    F12: 123
  };
});

// extension/src/content/scene/ops.ts
function boundingBox(el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    w: Math.round(r.width),
    h: Math.round(r.height),
    cx: Math.round(r.left + r.width / 2),
    cy: Math.round(r.top + r.height / 2)
  };
}
function scrollElementIntoView(el) {
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth) {
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {}
  }
}
function clickElementCenter(el) {
  scrollElementIntoView(el);
  const r = boundingBox(el);
  clickAtViewport(r.cx, r.cy);
  return r;
}
function dblclickElementCenter(el) {
  scrollElementIntoView(el);
  const r = boundingBox(el);
  const rect = el.getBoundingClientRect();
  const opts = { bubbles: true, cancelable: true, clientX: r.cx, clientY: r.cy, button: 0 };
  dispatchClickSequence(el);
  el.dispatchEvent(new MouseEvent("dblclick", opts));
  return r;
}
function clickAtViewport(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el)
    return null;
  const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 };
  try {
    el.dispatchEvent(new PointerEvent("pointerover", opts));
    el.dispatchEvent(new MouseEvent("mouseover", opts));
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    if (el.focus)
      el.focus();
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.dispatchEvent(new MouseEvent("click", opts));
  } catch {}
  return el;
}
var init_ops = __esm(() => {
  init_input_simulation();
});

// extension/src/content/data/page-facts.ts
function documentFacts(doc = document, perf = performance) {
  let status;
  try {
    status = perf.getEntriesByType?.("navigation")[0]?.responseStatus;
  } catch {}
  return {
    pageUrl: doc.location.href,
    ...typeof perf.timeOrigin === "number" && Number.isFinite(perf.timeOrigin) ? { pageId: perf.timeOrigin } : {},
    ...typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { httpStatus: status } : {},
    ...doc.hidden === true ? { hidden: true } : {}
  };
}

// extension/src/content/canvas-bridge.ts
init_page_channel();
var CANVAS_LOG_CAP = 1000;
var CANVAS_OBJECT_CAP = 500;
var canvasLogBuffer = [];
var canvasObjectBuffer = [];
var canvasMetaById = new Map;
var lastCanvasStatus = null;
function getCanvasBridgeStatus() {
  return lastCanvasStatus || {
    installed: false,
    logSize: 0,
    objectSize: 0,
    kindCounts: {}
  };
}
function canvasOrder() {
  return [...canvasMetaById.values()].sort((a, b) => {
    const left = typeof a.domIndex === "number" ? a.domIndex : Number.MAX_SAFE_INTEGER;
    const right = typeof b.domIndex === "number" ? b.domIndex : Number.MAX_SAFE_INTEGER;
    if (left !== right)
      return left - right;
    return String(a.canvasId || "").localeCompare(String(b.canvasId || ""));
  });
}
function resolveCanvasIdForIndex(canvasIndex) {
  if (canvasIndex === undefined)
    return;
  const ordered = canvasOrder();
  return String(ordered[canvasIndex]?.canvasId || "") || null;
}
function getCanvasBridgeLog(opts) {
  const kinds = (opts?.kinds || []).map((k) => String(k).trim()).filter(Boolean);
  const canvasId = resolveCanvasIdForIndex(opts?.canvasIndex);
  let entries = canvasLogBuffer.slice();
  if (canvasId === null)
    entries = [];
  else if (canvasId)
    entries = entries.filter((entry) => String(entry.canvasId || "") === canvasId);
  if (kinds.length > 0) {
    entries = entries.filter((entry) => kinds.includes(String(entry.kind || "").trim()));
  }
  return {
    installed: true,
    total: entries.length,
    kindCounts: summarizeKinds(entries),
    entries: entries.slice(-Math.max(1, opts?.limit || 100))
  };
}
function getCanvasBridgeObjects(opts) {
  const kind = String(opts?.kind || "").trim();
  const canvasId = resolveCanvasIdForIndex(opts?.canvasIndex);
  let objects = canvasObjectBuffer.slice();
  if (canvasId === null)
    objects = [];
  else if (canvasId)
    objects = objects.filter((entry) => String(entry.canvasId || "") === canvasId);
  if (kind) {
    objects = objects.filter((entry) => String(entry.kind || "").trim() === kind);
  }
  return {
    installed: true,
    total: objects.length,
    objects: objects.slice(-Math.max(1, opts?.limit || 100))
  };
}
function updateCanvasMeta(entry) {
  const detailMeta = entry.canvas && typeof entry.canvas === "object" ? entry.canvas : null;
  const canvasId = String(detailMeta?.canvasId || entry.canvasId || "").trim();
  if (!canvasId)
    return;
  const next = { ...canvasMetaById.get(canvasId) || {}, canvasId };
  if (detailMeta)
    Object.assign(next, detailMeta);
  if (typeof entry.domIndex === "number")
    next.domIndex = entry.domIndex;
  canvasMetaById.set(canvasId, next);
}
function pushBounded(arr, item, cap) {
  if (arr.length >= cap)
    arr.shift();
  arr.push(item);
}
function summarizeKinds(entries) {
  const out = {};
  for (const entry of entries) {
    const kind = String(entry.kind || "").trim();
    if (!kind)
      continue;
    out[kind] = (out[kind] || 0) + 1;
  }
  return out;
}
document.addEventListener(CH.canvasLog, (e) => {
  try {
    const entry = e.detail;
    updateCanvasMeta(entry);
    pushBounded(canvasLogBuffer, entry, CANVAS_LOG_CAP);
    lastCanvasStatus = {
      installed: true,
      logSize: canvasLogBuffer.length,
      objectSize: canvasObjectBuffer.length,
      kindCounts: summarizeKinds(canvasLogBuffer)
    };
  } catch {}
});
document.addEventListener(CH.canvasObject, (e) => {
  try {
    pushBounded(canvasObjectBuffer, e.detail, CANVAS_OBJECT_CAP);
    lastCanvasStatus = {
      installed: true,
      logSize: canvasLogBuffer.length,
      objectSize: canvasObjectBuffer.length,
      kindCounts: summarizeKinds(canvasLogBuffer)
    };
  } catch {}
});
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "get_canvas_bridge_status") {
    sendResponse({
      success: true,
      data: getCanvasBridgeStatus()
    });
    return true;
  }
  if (msg.type === "get_canvas_bridge_log") {
    sendResponse({
      success: true,
      data: getCanvasBridgeLog({
        kinds: Array.isArray(msg.kinds) ? msg.kinds : [],
        limit: msg.limit,
        canvasIndex: typeof msg.canvasIndex === "number" ? msg.canvasIndex : undefined
      })
    });
    return true;
  }
  if (msg.type === "get_canvas_bridge_objects") {
    sendResponse({
      success: true,
      data: getCanvasBridgeObjects({
        kind: msg.kind,
        limit: msg.limit,
        canvasIndex: typeof msg.canvasIndex === "number" ? msg.canvasIndex : undefined
      })
    });
    return true;
  }
});

// extension/src/content/dom-observer.ts
var domDirty = false;
var lastMutation = performance.now();
function getDomDirty() {
  attach();
  return domDirty;
}
function setDomDirty(v) {
  domDirty = v;
}
function getLastMutation() {
  attach();
  return lastMutation;
}
var domObserver = new MutationObserver((records) => {
  lastMutation = performance.now();
  if (!domDirty && records.some((r) => r.type === "childList"))
    domDirty = true;
});
var observedBody = null;
var loading = true;
function attach() {
  const body = document.body;
  if (!body || body === observedBody)
    return;
  domObserver.disconnect();
  domObserver.observe(body, { childList: true, subtree: true, attributes: true, characterData: true });
  if (!loading) {
    lastMutation = performance.now();
    domDirty = true;
  }
  observedBody = body;
}
attach();
loading = false;
window.addEventListener("beforeunload", () => {
  domObserver.disconnect();
});

// extension/src/content/monitor.ts
init_page_channel();
init_sensitive();
init_ref_registry();
init_a11y_tree();

// shared/mask.ts
var MASK = "[masked]";
var NAME = "passw(?:or)?d|passcode|passphrase|pwd|secret|token|(?:api|private|access)[_ -]?key|credential|csrf|xsrf|jwt|session[_-]?id|signature";
var SECRET_PARAM = new RegExp(`${NAME}|auth(?!or)|\\b(?:key|code|sig|sid|pass|pin|otp|session|cookie)$`, "i");
var SECRET_PLACE = /reset|invit|token|magic|verif|confirm|activat|hook|auth|login|signin|session|share|unsubscribe/i;
var RANDOM = /(?<![A-Za-z0-9])(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{20,}|(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[a-z])(?=[\w-]*[A-Z])[\w-]{20,}/;
var KNOWN_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)|\b(?:eyJ[\w-]{8,}\.[\w.-]+|sk[-_][\w-]{16,}|gh[a-z]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|xox[a-z]-[\w-]{10,}|A[KS]IA[A-Z0-9]{16}|AIza[\w-]{30,}|ya29\.[\w-]{10,})/g;
var ADDRESS = /(?:\b[a-z][\w+.-]{0,20}:\/\/|(?<![\w:/.])\/)[^\s"'<>\\]+/gi;
var QUOTED = String.raw`\\["'](?:\\{4}|\\{3}["']|(?!\\["']).)*(?:\\["'])?|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?`;
var field = (names, bare) => new RegExp(String.raw`((?:${names})(?:\\?["'])?\s*[:=]\s*)(?!\s*\[masked\])(${QUOTED}|${bare})`, "gi");
var HEADER = field("authorization|cookie", String.raw`[^\r\n"']+`);
var BARE = String.raw`[^\s"'\\,;&<>)}\]]+`;
var FIELD = field(`(?:${NAME})[\\w-]*`, BARE);
var DEEP_FIELD = new RegExp(String.raw`((?:(?:${NAME})[\w-]*|authorization|cookie)\\{2,}["']\s*[:=]\s*)(?!\[masked\])(?:(\\{2,}["'])[\s\S]*?(?:(?<!\\)\2|$)|${BARE})`, "gi");
function decoded(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
function maskUrl(url) {
  if (/^data:/i.test(url))
    return `data:${MASK}`;
  const cut = url.search(/[?#]/);
  let secretPlace = false;
  const path = (cut < 0 ? url : url.slice(0, cut)).replace(/\/\/[^/]*@/, `//${MASK}@`).split("/").map((part) => {
    if (secretPlace && RANDOM.test(part))
      return MASK;
    secretPlace ||= SECRET_PLACE.test(part);
    return part;
  }).join("/");
  const rest = (cut < 0 ? "" : url.slice(cut)).replace(/([?&;#])([^=&;#]*)(?:=([^&;#]*))?/g, (all, sep, key, value) => {
    if (value === undefined)
      return RANDOM.test(key) ? sep + MASK : all;
    const plain = decoded(value);
    return value && (SECRET_PARAM.test(decoded(key)) || RANDOM.test(plain) || maskSecrets(plain) !== plain) ? `${sep}${key}=${MASK}` : all;
  });
  return (path + rest).replace(KNOWN_KEY, MASK);
}
function maskSecrets(text) {
  const hide = (_, name, value) => {
    const quote = /^\\?["']/.exec(value)?.[0] ?? "";
    return name + quote + MASK + quote;
  };
  return text.replace(KNOWN_KEY, MASK).replace(ADDRESS, (a) => maskUrl(a)).replace(HEADER, hide).replace(FIELD, hide).replace(/\b(bearer|basic)\s+(?=\S*\d)[\w.~+/=-]{8,}/gi, `$1 ${MASK}`).replace(DEEP_FIELD, `$1$2${MASK}$2`);
}

// extension/src/content/actions/type.ts
init_input_simulation();
init_element_discovery();
init_ref_registry();
init_a11y_tree();
init_sensitive();

// extension/src/content/document-edits.ts
function markDocumentEdited() {
  document.__interceptorEdited = true;
}

// extension/src/content/semantic-match.ts
init_sensitive();
init_ref_registry();
init_element_discovery();
init_a11y_tree();
function findBestMatch(name, role, text, requireUnique = false) {
  const query = lineName(name || text || "").toLowerCase();
  if ((name !== undefined || text !== undefined) && !query)
    return null;
  const targetRole = (role || "").toLowerCase();
  const isTextPseudoRole = targetRole === "text";
  let best = null;
  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref();
    if (!el || !el.isConnected || !isVisible(el))
      continue;
    const elRole = getEffectiveRole(el).toLowerCase();
    if (targetRole && !isTextPseudoRole && elRole !== targetRole)
      continue;
    const accessibleName = getAccessibleName(el);
    const elName = lineName(accessibleName).toLowerCase();
    let score = 0;
    if (targetRole && !isTextPseudoRole) {
      const label = elName || lineName(el.getAttribute("placeholder") || "").toLowerCase();
      if (query && label !== query)
        continue;
      score = query ? elName ? 150 : 90 : 50;
      if (best && requireUnique) {
        return { success: false, delivered: false, error: "Multiple controls match; nothing was sent. Read the page and use a specific ref." };
      }
      if (best && targetRole === "button" && query && elName && best.score === score) {
        return { success: false, delivered: false, error: `Multiple buttons match; nothing was sent. Read the page and use a specific ref (matches include ${best.refId} and ${refId}).` };
      }
    } else if (query) {
      if (elName === query)
        score += 100;
      else if (elName.includes(query))
        score += 60;
      if (isTextPseudoRole) {
        const elText = lineName(elRole === "button" ? buttonText(el) : safeText(el)).toLowerCase();
        if (elText === query)
          score += 80;
        else if (elText.includes(query))
          score += 50;
      } else {
        if (el.getAttribute("id")?.toLowerCase().includes(query))
          score += 50;
        if (el.getAttribute("placeholder")?.toLowerCase().includes(query))
          score += 40;
      }
    }
    if (score >= 30 && (!best || score > best.score)) {
      best = { refId, role: getEffectiveRole(el), name: accessibleName, score, element: el };
    }
  }
  return best;
}

// extension/src/content/actions/click.ts
init_input_simulation();
init_ref_registry();
init_deep_query();
init_a11y_tree();
init_element_discovery();
async function handleClick(action) {
  const el = resolveElement(action.index, action.ref);
  if (!el)
    return staleElementError(action, "clicked");
  scrollIntoViewIfNeeded(el);
  const mutation = waitForMutation(200);
  dispatchClickSequence(el, action.x, action.y);
  const clickMsg = `clicked [${action.ref || action.index}]${action.x !== undefined ? ` at (${action.x},${action.y})` : ""}`;
  const mutated = await mutation;
  if (!mutated) {
    return { success: true, data: clickMsg, warning: "no DOM change after click — if the site requires trusted events, try: interceptor click --trusted " + (action.ref || action.index) };
  }
  return { success: true, data: clickMsg };
}
async function handleClickSelector(action) {
  const selector = String(action.selector ?? "");
  if (!selector)
    return { success: false, error: "click_selector: no selector given" };
  let matches;
  try {
    matches = queryAllDeep(selector);
  } catch {
    return { success: false, error: `click_selector: invalid CSS selector ${JSON.stringify(selector)}` };
  }
  const nth = typeof action.nth === "number" ? action.nth : 0;
  const el = matches[nth];
  if (!el) {
    return {
      success: false,
      error: `click_selector: ${selector} matched ${matches.length} element(s); no index ${nth}`
    };
  }
  scrollIntoViewIfNeeded(el);
  const mutation = waitForMutation(200);
  dispatchClickSequence(el, action.x, action.y);
  const clickedRef = getOrAssignRef(el);
  const mutated = await mutation;
  const msg = `clicked ${clickedRef} — ${selector}[${nth}] of ${matches.length}`;
  if (!mutated) {
    return { success: true, data: msg, refId: clickedRef, warning: `no DOM change after click — if the site requires trusted events, try: interceptor click --trusted ${clickedRef}` };
  }
  return { success: true, data: msg, refId: clickedRef };
}
function targetOf(action, done) {
  const { role, name } = action.semantic ?? action;
  if (action.ref === undefined && action.index === undefined && (name !== undefined || role !== undefined)) {
    assignInteractiveRefs();
    const match = findBestMatch(name, role);
    if (!match)
      return { success: false, error: `no element matching ${role}:${name}` };
    return "error" in match ? match : match.element;
  }
  return resolveElement(action.index, action.ref) ?? staleElementError(action, done);
}
async function handleDblclick(action) {
  const el = targetOf(action, "double-clicked");
  if (!(el instanceof Element))
    return el;
  scrollIntoViewIfNeeded(el);
  dispatchClickSequence(el, action.x, action.y);
  const rect = el.getBoundingClientRect();
  const cx = action.x !== undefined ? rect.left + action.x : rect.left + rect.width / 2;
  const cy = action.y !== undefined ? rect.top + action.y : rect.top + rect.height / 2;
  el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
  return { success: true };
}
async function handleRightclick(action) {
  const el = targetOf(action, "right-clicked");
  if (!(el instanceof Element))
    return el;
  scrollIntoViewIfNeeded(el);
  const rect = el.getBoundingClientRect();
  const x = action.x !== undefined ? rect.left + action.x : rect.left + rect.width / 2;
  const y = action.y !== undefined ? rect.top + action.y : rect.top + rect.height / 2;
  el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
  return { success: true };
}
async function handleClickAt(action) {
  const cx = action.x;
  const cy = action.y;
  const targetEl = document.elementFromPoint(cx, cy);
  if (!targetEl)
    return { success: false, error: `no element at viewport coordinates (${cx}, ${cy})` };
  const opts = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, button: 0 };
  targetEl.dispatchEvent(new PointerEvent("pointerover", opts));
  targetEl.dispatchEvent(new MouseEvent("mouseover", opts));
  targetEl.dispatchEvent(new PointerEvent("pointerdown", opts));
  targetEl.dispatchEvent(new MouseEvent("mousedown", opts));
  if (targetEl.focus)
    targetEl.focus();
  targetEl.dispatchEvent(new PointerEvent("pointerup", opts));
  targetEl.dispatchEvent(new MouseEvent("mouseup", opts));
  targetEl.dispatchEvent(new MouseEvent("click", opts));
  const targetRef = getOrAssignRef(targetEl);
  return { success: true, data: { clicked: targetRef, tag: targetEl.tagName.toLowerCase(), at: { x: cx, y: cy } } };
}
async function handleWhatAt(action) {
  const wx = action.x;
  const wy = action.y;
  const whatEl = document.elementFromPoint(wx, wy);
  if (!whatEl)
    return { success: true, data: { element: null, at: { x: wx, y: wy } } };
  const whatRef = getOrAssignRef(whatEl);
  const whatRect = whatEl.getBoundingClientRect();
  return {
    success: true,
    data: {
      ref: whatRef,
      tag: whatEl.tagName.toLowerCase(),
      role: getEffectiveRole(whatEl),
      name: getAccessibleName(whatEl),
      rect: { top: whatRect.top, left: whatRect.left, width: whatRect.width, height: whatRect.height }
    }
  };
}

// extension/src/content/actions/type.ts
function isSubmittableField(el) {
  if (el.tagName === "TEXTAREA")
    return false;
  const type = (el.getAttribute("type") || "text").toLowerCase();
  if (type === "search" || el.getAttribute("role") === "searchbox")
    return true;
  const form = el.form;
  if (!form)
    return false;
  if (form.getAttribute("role") === "search")
    return true;
  return !!form.querySelector("button:not([type]), button[type=submit], input[type=submit], input[type=image]");
}
function around(el) {
  const all = [];
  for (let up = el;up = up.parentElement ?? up.getRootNode().host ?? null; )
    all.push(up);
  return all;
}
function laidOut(i) {
  if (!isVisible(i))
    return false;
  const { right, bottom } = i.getBoundingClientRect(), left = right + scrollX, top = bottom + scrollY;
  if (left > 0 && top > 0)
    return true;
  const scrolled = around(i).filter((up) => up !== document.scrollingElement), by = (way) => scrolled.reduce((sum, up) => sum + up[way], 0);
  return left + by("scrollLeft") > 0 && top + by("scrollTop") > 0;
}
function siblings(el) {
  const found = [];
  walkWithShadow(document, (i) => {
    if (i.tagName === "INPUT" && i.type !== "hidden" && i.form === el.form)
      found.push(i);
  });
  return found;
}
function singleRuns(el) {
  const near = siblings(el), own = near.filter((i) => i.getRootNode() === el.getRootNode()), all = own.filter((i) => i.maxLength === 1).length > 1 ? own : near;
  const laid = laidOut(el), clear = textBoxVisible(el), shown = (i) => laidOut(i) === laid;
  const later = (i) => !isVisible(i) && getComputedStyle(i).visibility !== "hidden";
  const ways = [(i) => shown(i) && textBoxVisible(i) === clear && !i.matches(":disabled"), (i) => shown(i) && textBoxVisible(i) === clear, shown, (i) => shown(i) || later(i)];
  return ways.map((fits) => {
    const some = all.filter((i) => i === el || fits(i)), at = some.indexOf(el), end = some.findIndex((i, k) => k > at && i.maxLength !== 1);
    return some.slice(some.findLastIndex((i, k) => k < at && i.maxLength !== 1) + 1, end === -1 ? undefined : end);
  });
}
var SAYS_DIGIT = /\b(digit|ziffer|stelle|chiffre|cifra|d[ií]gito|cijfer)\b|цифр|位|桁|자리/i;
var LENGTH = /\p{Nd}+[-\u2010-\u2013] ?(digit|ziffer|stell|chiffre|cifra|d[ií]gito|cijfer|цифр)\p{L}*/giu;
var alikeNames = (names) => names.every((name) => SAYS_DIGIT.test(name)) || new Set(names.map((name) => name.replace(/\p{Nd}+/gu, ""))).size === 1;
var counts = (names) => names.every((name) => SAYS_DIGIT.test(name)) || alikeNames(names) && /\p{Nd}/u.test(names[0]);
function wantsMore(i) {
  if (i.minLength > 1 || Number(i.min) > 9 || Number(i.max) > 9)
    return true;
  try {
    return !!i.pattern && ![..."0123456789"].some((digit) => new RegExp(`^(?:${i.pattern})$`, "v").test(digit));
  } catch {
    return false;
  }
}
function rowOf(el) {
  const laid = laidOut(el), clear = textBoxVisible(el), all = siblings(el).filter((i) => laidOut(i) === laid && textBoxVisible(i) === clear);
  const { offsetWidth: w, offsetHeight: h } = el, { top } = el.getBoundingClientRect();
  const same = (i) => i.type === el.type && Math.abs(i.offsetWidth - w) <= w * 0.15 && Math.abs(i.offsetHeight - h) <= h * 0.15;
  const run = (fits) => {
    let first = all.indexOf(el), end = first + 1;
    while (first > 0 && fits(all[first - 1]))
      first--;
    while (end < all.length && fits(all[end]))
      end++;
    return all.slice(first, end);
  };
  const fieldOf = (i) => (i.name || i.id).replace(LENGTH, ""), nameOf = (i) => getAccessibleName(i).replace(LENGTH, "") || fieldOf(i);
  const row = run((i) => same(i) && Math.abs(i.getBoundingClientRect().top - top) < h / 2), names = row.map(nameOf), alike = alikeNames(names);
  const single = (i) => i.maxLength === 1 || /^\^?(\\d|\[0-9\]|\[\\d\])(\{1\})?\$?$/.test(i.pattern);
  const sure = row.every((i) => single(i) || i === el && i.maxLength > 1);
  const own = row.some((i) => i.maxLength !== 1 && wantsMore(i) || /\bcc-/.test(i.autocomplete));
  const narrow = !own && w <= h * (el.maxLength > 1 ? 1.2 : 1.5), wide = !own && w > h * 1.5 && el.maxLength < 0 && alike;
  const boxes = !own && row.length > 3 && (sure || narrow || wide && (counts(names) || counts(row.map(fieldOf))));
  const lines = narrow && (row.length === 2 || row.length === 3) ? run(same) : [];
  return { row, alike, boxes, sure, wide, split: lines.length > 3 && alikeNames(lines.map(nameOf)) ? lines.length : 0 };
}
function codeRowSize(el) {
  if (el.tagName !== "INPUT")
    return 0;
  const box = el;
  if (box.maxLength === 1) {
    return singleRuns(box).find((run) => run.length > 1)?.length ?? 0;
  }
  const { row, alike, boxes, sure, split } = rowOf(box);
  return boxes && (alike || row[0] === box && (sure || box.maxLength < row.length)) ? row.length : split;
}
function codeBoxes(el, text) {
  const n = text.length;
  if (el.maxLength === 1 && n > 1) {
    const laid = laidOut(el);
    for (const run of singleRuns(el).map((it) => it.slice(it.indexOf(el)).slice(0, n))) {
      if (run.length === n && !run.some((i, k) => k > 0 && laidOut(i) === laid && laidOut(run[k - 1]) !== laid))
        return run;
    }
    return { error: `this box takes one character and is not the first of ${n} boxes; nothing was typed` };
  }
  if (!/^\d{4,8}$/.test(text))
    return;
  const { row, alike, boxes, sure, wide, split } = rowOf(el), here = row.indexOf(el);
  if (boxes && row.length === n && here === 0 && (sure || alike || el.maxLength < n))
    return row;
  const unclear = split === n || alike && boxes && el.offsetWidth <= el.offsetHeight * 1.5 || wide && row.length === n;
  if (!unclear && (el.maxLength < 0 || el.maxLength >= n))
    return;
  return { error: `${row.length === 1 ? `this field takes ${el.maxLength} characters, and the value has ${n}` : `this is box ${here + 1} of ${row.length} that look alike, and it is not clear which of them take the ${n} digits`}; nothing was typed. Name the first box of a row with one box for each digit, or the field that takes the whole value` };
}
async function typeOneEach(boxes, text) {
  const laid = laidOut(boxes[0]);
  let typed = 0, cleared = 0;
  const left = (box) => [...box.value.replace(/[\s\u200b-\u200f\u2060\ufeff]/g, "")];
  const shows = (box, k) => {
    const [only, more] = left(box);
    return box.value === text[k] || !!only && !more && (only.toLowerCase() === text[k].toLowerCase() || !/[a-z0-9]/i.test(only));
  };
  const right = (box, k) => box.isConnected && shows(box, k);
  const wrong = (box, k) => box.isConnected && left(box).length > 0 && !shows(box, k);
  const holder = around(boxes[0]).find((el) => boxes.every((box) => around(box).includes(el)));
  const inside = () => {
    const found = [], own = getShadowRoot(holder);
    for (const root of own ? [own, holder] : [holder])
      walkWithShadow(root, (i) => {
        if (i.tagName === "INPUT")
          found.push(i);
      });
    return found;
  };
  const names = (i) => [getAccessibleName(i), i.name].map((name) => name.replace(/\p{Nd}+/gu, "") || name);
  const before = inside(), places = boxes.map((box) => before.indexOf(box)), was = boxes.map((box) => ({ type: box.type, names: names(box) }));
  const again = (it, { type, names: had }) => it.type === type && (it.maxLength === 1 || names(it).some((name, n) => name && name === had[n]) || !(names(it).join("") || had.join("")));
  const find = () => {
    if (!holder.isConnected || boxes.every((box) => box.isConnected))
      return;
    const now = inside();
    for (const it of now) {
      const shown = left(it).join("");
      if (shown && !before.includes(it) && text.slice(0, typed).includes(shown))
        markSensitive(it);
    }
    if (now.length !== before.length)
      return;
    const there = places.map((at) => now[at]), next = boxes.map((box, k) => box.isConnected || !again(there[k], was[k]) ? box : there[k]);
    if (!next.slice(0, typed).some(wrong))
      boxes = next;
    there.forEach((it, k) => {
      if (it === boxes[k] || k < typed && shows(it, k))
        markSensitive(it);
    });
  };
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const put = async (k, value) => {
    let el = boxes[k];
    markSensitive(el);
    el.focus();
    if (!document.hasFocus())
      for (const name of ["focus", "focusin"])
        el.dispatchEvent(new FocusEvent(name, { bubbles: name === "focusin", composed: true }));
    find();
    if (!el.isConnected) {
      if (!ready(k))
        return false;
      el = boxes[k];
    }
    setValue.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    markDocumentEdited();
    await untilNextTask();
    if (value)
      typed++;
    else
      cleared++;
    find();
    return true;
  };
  const stopped = (why) => ({ success: false, ...typed ? {} : { delivered: false }, error: `${why}; ${typed ? `${typed} of ${text.length} characters were typed. Read the page and clear the boxes before another try` : cleared ? "old characters were cleared, and no character was typed. Read the page before another try" : "nothing was typed"}` });
  const redrawn = "the page drew its boxes anew or took them away", unkept = (some) => `the page did not keep one character in each box (${some.filter(right).length} of ${some.length} are right)`;
  const single = boxes.every((box) => box.maxLength === 1);
  const ready = (k) => boxes[k].isConnected && !boxes[k].matches(":disabled") && (!laid || laidOut(boxes[k]));
  for (const k of boxes.keys())
    if (boxes[k].value && ready(k))
      await put(k, "");
  for (const k of [...text].keys()) {
    for (const end = Date.now() + 2000;!ready(k) && holder.isConnected && Date.now() < end; find())
      await waitForMutation(100);
    if (!ready(k))
      return stopped(boxes[k].isConnected ? `box ${k + 1} of ${boxes.length} is locked` : redrawn);
    if (!await put(k, text[k]))
      return stopped(redrawn);
    if (typed === text.length)
      break;
    const kept = boxes.slice(0, typed);
    if (single ? kept.some(wrong) : !kept.every(right))
      return stopped(kept.some((box) => !box.isConnected) ? redrawn : unkept(kept));
  }
  for (const end = Date.now() + 500;!boxes.every(right) && boxes.some((box) => box.isConnected) && Date.now() < end; find())
    await waitForMutation(50);
  const data = { typed: true, elementType: "input", method: "nativeSetter", boxes: boxes.length };
  if (boxes.every(right))
    return { success: true, data };
  if (boxes.every((box) => !box.isConnected || !left(box).length))
    return { success: true, warning: "the page took or emptied its boxes after the last character; read it to see whether the code was accepted", data };
  return stopped(unkept(boxes));
}
async function handleInputText(action) {
  const el = resolveElement(action.index, action.ref);
  if (!el)
    return staleElementError(action, "typed");
  if (el.tagName === "SELECT") {
    if (action.sensitive === true)
      return { success: false, delivered: false, error: "credential delivery requires a text field" };
    return handleSelectOption({ ...action, value: action.text });
  }
  if (action.sensitive === true || isSensitive(el))
    markSensitive(el);
  const text = action.text;
  const tag = el.tagName;
  const boxes = action.sensitive === true && tag === "INPUT" ? codeBoxes(el, text) : undefined;
  if (boxes)
    return "error" in boxes ? { success: false, delivered: false, ...boxes } : typeOneEach(boxes, text);
  el.focus();
  const isContentEditable = el.getAttribute("contenteditable") === "true" || el.isContentEditable;
  const isStandardInput = tag === "INPUT" || tag === "TEXTAREA";
  if (isStandardInput) {
    const inputEl = el;
    if (action.clear) {
      inputEl.value = "";
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(inputEl, (action.clear ? "" : inputEl.value) + text);
    } else {
      inputEl.value = (action.clear ? "" : inputEl.value) + text;
    }
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    markDocumentEdited();
    return { success: true, data: { typed: true, elementType: "input", method: "nativeSetter", ...isSubmittableField(inputEl) ? { submittable: true } : {} } };
  }
  if (isContentEditable) {
    if (action.clear) {
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
    } else {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    if (document.execCommand("insertText", false, text))
      markDocumentEdited();
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return { success: true, data: { typed: true, elementType: "contenteditable", method: "execCommand" } };
  }
  const shadowRoot = getShadowRoot(el);
  if (shadowRoot) {
    const innerInput = shadowRoot.querySelector("input, textarea, [contenteditable='true']");
    if (innerInput) {
      return handleInputText({ type: "input_text", ref: getOrAssignRef(innerInput), text, clear: action.clear, sensitive: action.sensitive });
    }
  }
  const role = el.getAttribute("role");
  if (role === "textbox" || role === "combobox") {
    if (action.clear) {
      el.textContent = "";
    }
    el.textContent = (action.clear ? "" : el.textContent || "") + text;
    markDocumentEdited();
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return { success: true, data: { typed: true, elementType: `role=${role}`, method: "textContent" } };
  }
  return { success: false, delivered: false, error: `element is <${tag.toLowerCase()}${isContentEditable ? " contenteditable" : ""}> — unsupported input type` };
}
var ENTER_SENDS = new Set(["text", "search", "tel", "url", "email", "password", "date", "month", "week", "time", "datetime-local", "number"]);
function fieldInForm(action) {
  const semantic = action.semantic;
  let el;
  if (semantic) {
    const role = typeof semantic.role === "string" ? semantic.role.trim().toLowerCase() : "";
    if (!role || role === "text" || typeof semantic.name !== "string" || !semantic.name.trim()) {
      return { success: false, delivered: false, error: "submitting by name requires an exact role and name" };
    }
    assignInteractiveRefs();
    const match = findBestMatch(semantic.name, role, undefined, true);
    if (!match)
      return { success: false, delivered: false, error: "no control has that exact role and name; nothing was submitted" };
    if ("error" in match)
      return match;
    el = match.element;
  } else {
    el = resolveElement(action.index, action.ref);
  }
  if (!el)
    return staleElementError(action, "submitted");
  const form = el.form ?? el.closest("form");
  if (!form) {
    return { success: false, error: "this element is not inside a form, so there is nothing to submit; click the page's search or submit button instead (or use --keys Enter --trusted)" };
  }
  return { el, form };
}
function defaultButton(form, root) {
  return Array.from(root.querySelectorAll("button, input[type=submit], input[type=image]")).find((e) => e.form === form && (e.type === "submit" || e.type === "image"));
}
async function untilNextTask() {
  const { port1, port2 } = new MessageChannel;
  await new Promise((resolve) => {
    port1.onmessage = () => resolve();
    port2.postMessage(null);
  });
  port1.close();
  port2.close();
}
async function handleValidateForm(action) {
  const found = fieldInForm(action);
  if ("success" in found)
    return found;
  const { el, form } = found, root = form.getRootNode();
  if (!(el instanceof HTMLInputElement) || el.form !== form || !ENTER_SENDS.has(el.type) || el.matches(":disabled")) {
    return { success: false, delivered: false, error: "--validate requires an enabled field in which Enter sends the form" };
  }
  const refused = () => form.noValidate || defaultButton(form, root)?.formNoValidate ? [] : Array.from(form.elements).filter((e) => e.willValidate && !e.validity.valid);
  if (!refused().length)
    return { success: true, data: { pressed: false, refused: [] } };
  const scope = root === form.ownerDocument ? form.ownerDocument.defaultView ?? root : root;
  let checked = false;
  const hold = (event) => {
    if (event.type === "invalid")
      checked ||= event.target?.form === form;
    else if (event.target === form) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  for (const type of ["submit", "invalid"])
    scope.addEventListener(type, hold, true);
  try {
    el.focus();
    const uncancelled = dispatchKeySequence(el, "Enter");
    await untilNextTask();
    const fields = uncancelled ? refused() : [];
    if (fields.length && !checked)
      form.reportValidity();
    const more = Math.max(fields.length - 10, 0);
    return { success: true, data: { pressed: true, ...more ? { more } : {}, refused: fields.slice(0, 10).map((e) => ({ name: lineName(getAccessibleName(e)).slice(0, 80) || e.name || e.type, message: e.validationMessage.slice(0, 200) })) } };
  } finally {
    for (const type of ["submit", "invalid"])
      scope.removeEventListener(type, hold, true);
  }
}
async function handleSubmitForm(action) {
  const semantic = action.semantic;
  const found = fieldInForm(action);
  if ("success" in found)
    return found;
  const { el, form } = found;
  const enter = action.keys === "Enter";
  const root = form.getRootNode();
  if (enter) {
    if (!(el instanceof HTMLInputElement) || el.form !== form || !["text", "search"].includes(el.type) || el.matches(":disabled")) {
      return { success: false, delivered: false, error: "recorded form Enter requires an enabled text or search field" };
    }
    const button = defaultButton(form, root);
    let attempted = false, pressed = false;
    let invalid = false;
    const scope = root === form.ownerDocument ? form.ownerDocument.defaultView ?? root : root;
    const observe = (event) => {
      if (event.type === "click") {
        pressed ||= !!button?.contains(event.target);
      } else if (event.target === form) {
        if (event.type === "submit" && attempted) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        attempted = true;
      } else if (event.type === "invalid" && event.target?.form === form) {
        invalid = true;
      }
    };
    const events = ["submit", "formdata", "invalid", "click"];
    for (const type of events)
      scope.addEventListener(type, observe, true);
    try {
      el.focus();
      if (el.form !== form || root.activeElement !== el) {
        return { success: false, delivered: false, error: "the recorded form field could not be focused" };
      }
      const uncancelled = dispatchKeySequence(el, "Enter");
      await untilNextTask();
      if (!uncancelled || attempted || pressed)
        return { success: true };
      if (invalid)
        return { success: false, error: "the form did not pass its own validation" };
    } finally {
      for (const type of events)
        scope.removeEventListener(type, observe, true);
    }
    if (el.form !== form || root.activeElement !== el || el.matches(":disabled") || !["text", "search"].includes(el.type))
      return { success: true };
  }
  const submitter = defaultButton(form, enter ? root : form.ownerDocument);
  if (enter && !submitter && Array.from(form.elements).some((field) => field !== el && field instanceof HTMLInputElement && ENTER_SENDS.has(field.type))) {
    return { success: false, error: "Enter was pressed, but it does not send this form: the form has more than one field and no submit button. Nothing was sent; use --submit without --keys to send it" };
  }
  if (submitter?.matches(":disabled")) {
    return { success: false, error: "the form's submit button is disabled, so Enter would not submit it; read the page for what it is waiting on" };
  }
  if (!form.noValidate && !submitter?.formNoValidate && !form.checkValidity()) {
    const invalid = Array.from(form.elements).find((e) => e.validity && !e.validity.valid);
    return { success: false, error: `the form did not pass its own validation${invalid ? `: ${invalid.validationMessage || "a field is invalid"}` : ""}` };
  }
  if (submitter)
    submitter.click();
  else if (typeof HTMLFormElement.prototype.requestSubmit === "function")
    HTMLFormElement.prototype.requestSubmit.call(form);
  else if (semantic || enter)
    return { success: false, delivered: false, error: "this browser cannot submit the form with its submit handlers" };
  else
    form.submit();
  return { success: true, data: { submitted: true, action: form.getAttribute("action") ?? "", method: (form.getAttribute("method") || "get").toLowerCase(), submitter: submitter ? (submitter.value || submitter.textContent || "").trim() : null } };
}
async function handleSelectOption(action) {
  const found = targetOf(action, "selected");
  if (!(found instanceof Element))
    return found;
  const el = found;
  if (el.tagName !== "SELECT")
    return { success: false, error: "select requires a native <select>; use click/read for a custom dropdown" };
  const values = action.type === "select_options" ? action.values : [action.value];
  if (!Array.isArray(values) || !values.length || values.some((v) => typeof v !== "string"))
    return { success: false, error: "select requires an option value or label" };
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true")
    return { success: false, error: "select is disabled" };
  if (values.length > 1 && !el.multiple)
    return { success: false, delivered: false, error: `this list takes one choice, and ${values.length} were given; nothing was changed. Quote a choice of several words` };
  const options = Array.from(el.options);
  const chosen = new Set;
  for (const value of values) {
    const exact = options.find((option) => option.value === value);
    const labels = exact ? [] : options.filter((option) => option.label === value);
    const option = exact || (labels.length === 1 ? labels[0] : undefined);
    if (!option)
      return {
        success: false,
        error: (labels.length > 1 ? "option label is ambiguous; use its exact value" : "no matching option; use an exact value or unique label") + `${values.length > 1 ? ` (${JSON.stringify(String(value).slice(0, 160))}); nothing was changed` : ""}. Available options: ${JSON.stringify(options.slice(0, 30).map((o) => ({ value: o.value.slice(0, 160), label: o.label.slice(0, 160) })))}${options.length > 30 ? " (first 30)" : ""}`,
        data: { options: options.slice(0, 30).map((o) => ({ value: o.value.slice(0, 160), label: o.label.slice(0, 160), disabled: o.matches(":disabled") })), total: options.length, truncated: options.length > 30 }
      };
    if (option.matches(":disabled"))
      return { success: false, error: "option or its optgroup is disabled" };
    chosen.add(option);
  }
  const said = Array.from(chosen, (o) => ({ value: o.value, label: o.label }));
  const data = values.length > 1 ? { chosen: said } : said[0];
  const previous = Array.from(el.selectedOptions);
  const asWanted = () => el.selectedOptions.length === chosen.size && Array.from(el.selectedOptions).every((o) => chosen.has(o));
  if (asWanted())
    return { success: true, data: { ...data, changed: false } };
  if (values.length > 1)
    for (const option of options)
      option.selected = chosen.has(option);
  else
    el.selectedIndex = options.indexOf([...chosen][0]);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  await Promise.resolve();
  if (!el.isConnected || !asWanted()) {
    if (!el.isConnected || el.selectedOptions.length !== previous.length || previous.some((o) => !o.selected))
      markDocumentEdited();
    return { success: false, error: "page did not retain the selected option; read the dropdown before retrying" };
  }
  markDocumentEdited();
  return { success: true, data: { ...data, changed: true } };
}
async function handleCheck(action) {
  const el = resolveElement(action.index, action.ref);
  if (!el)
    return staleElementError(action, "toggled");
  if (el.tagName !== "INPUT" || el.type !== "checkbox" && el.type !== "radio") {
    return { success: false, delivered: false, error: "check sets native checkboxes and radio buttons only; nothing was changed. Click this control instead: interceptor act <ref>" };
  }
  const target = action.checked !== undefined ? !!action.checked : !el.checked;
  if (el.checked !== target) {
    el.checked = target;
    if (el.checked === target)
      markDocumentEdited();
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return { success: true, data: { checked: el.checked } };
}

// extension/src/content/monitor-replay.ts
init_a11y_tree();
init_deep_query();
init_element_discovery();
init_element_tree();
init_ref_registry();
var REPLAY_VALUE_MAX = 2000;
var NAME_MAX = 400;
var REUSE_MS = 5000;
function parentOf(el) {
  return el.parentElement ?? (el.getRootNode().host ?? null);
}
function controlOf(target) {
  for (let el = target;el && el !== document.body && el !== document.documentElement; el = parentOf(el)) {
    if (isInteractive(el, INTERACTIVE_TAGS, INTERACTIVE_ROLES, getComputedStyle(el))) {
      if (el instanceof HTMLLabelElement && el.control)
        return el.control;
      return el;
    }
  }
  return target.closest("label")?.control ?? null;
}
function formButtons(el) {
  const form = el.form ?? el.closest("form");
  if (!form)
    return [];
  return Array.from(form.getRootNode().querySelectorAll('button, input[type="submit"], input[type="image"]')).filter((b) => b.form === form && (!(b instanceof HTMLButtonElement) || b.type === "submit")).map((b) => lineName(getAccessibleName(b) || (b instanceof HTMLButtonElement ? buttonText(b) : "")).slice(0, NAME_MAX)).filter(Boolean).slice(0, 5);
}
var nameOf = (el) => lineName(getAccessibleName(el)).slice(0, NAME_MAX);
function describe(el) {
  const role = getEffectiveRole(el), name = nameOf(el);
  const out = { ref: getOrAssignRef(el), r: role };
  if (name)
    out.n = name;
  assignInteractiveRefs();
  const words = name || lineName(el.getAttribute("placeholder") ?? "");
  const match = role && words ? findBestMatch(words, role) : null;
  if (match && !("error" in match) && match.element === el)
    out.q = `${role}:${words}`;
  else {
    const selector = buildSelector(el);
    const nth = queryAllDeep(selector).indexOf(el);
    if (nth >= 0) {
      out.sel = selector;
      if (nth)
        out.nth = nth;
    }
  }
  return out;
}
var last = null;
function replayTarget(target, now = Date.now()) {
  if (!(target instanceof Element))
    return { ni: true };
  const el = controlOf(target);
  if (!el)
    return { ni: true };
  const fresh = last && last.el === el && now - last.at < REUSE_MS && (last.said.n ?? "") === nameOf(el) ? last.said : describe(el);
  last = { el, at: now, said: fresh };
  const box = el.getBoundingClientRect();
  return { ...fresh, box: [box.x, box.y, box.width, box.height, innerWidth, innerHeight, outerWidth - innerWidth, outerHeight - innerHeight, screenX, screenY].map(Math.round) };
}
function replayEdit(target) {
  if (target instanceof HTMLSelectElement) {
    const chosen = Array.from(target.selectedOptions, (o) => lineName(o.textContent ?? ""));
    const all = Array.from(target.options), vals = Array.from(target.selectedOptions, (o) => o.value);
    const exact = vals.join("").length <= REPLAY_VALUE_MAX && Array.from(target.selectedOptions).every((o) => all.find((x) => x.value === o.value) === o);
    return { opt: chosen.join(", ").slice(0, NAME_MAX), kind: "select", ...target.multiple ? { many: chosen.length, vals: exact ? vals : [] } : {} };
  }
  if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio"))
    return { kind: target.type };
  if (target instanceof HTMLInputElement && target.type === "file")
    return { kind: "file", v: Array.from(target.files ?? []).map((f) => f.name).join(", ") };
  return {};
}
var replayKey = (key, target) => {
  const buttons = key === "Enter" && target instanceof Element && !(target instanceof HTMLButtonElement) ? formButtons(target) : [];
  return buttons.length ? { fb: buttons } : {};
};
var forgetTarget = () => {
  last = null;
};

// extension/src/content/monitor.ts
var armed = false;
var sessionId = "";
var seq = 0;
var recentUserActions = [];
var RECENT_CAP = 16;
var CAUSE_WINDOW_MS = 500;
var mutationBatch = null;
var mutationFlushTimer = null;
var MUTATION_DEBOUNCE_MS = 50;
var MUTATION_TARGET_CAP = 5;
var scrollLastEmit = 0;
var scrollAccX = 0;
var scrollAccY = 0;
var scrollFlushTimer = null;
var SCROLL_THROTTLE_MS = 100;
var mutationObserver = null;
var NET_BODY_PREVIEW_CAP_DEFAULT = 64 * 1024;
var netBodyCap = NET_BODY_PREVIEW_CAP_DEFAULT;
var persistBodiesAlways = false;
var macro = null;
var pendingEnter = null;
var browsersTurn = (enter) => !!enter?.press && enter.press.eventPhase === Event.NONE && !enter.press.defaultPrevented && !enter.key.defaultPrevented;
var valueMax = () => macro ? REPLAY_VALUE_MAX : 120;
var attachedListeners = [];
function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}
function emit(evt) {
  if (!armed)
    return;
  try {
    const full = {
      t: Date.now(),
      s: seq++,
      k: evt.k || "unknown",
      sid: sessionId,
      ...evt
    };
    chrome.runtime.sendMessage({ type: "mon_evt", obj: full }).catch(() => {});
  } catch {}
}
function pushUserAction(s, t) {
  recentUserActions.push({ s, t });
  if (recentUserActions.length > RECENT_CAP)
    recentUserActions.shift();
}
function findCause(eventT) {
  for (let i = recentUserActions.length - 1;i >= 0; i--) {
    const ua = recentUserActions[i];
    if (eventT - ua.t <= CAUSE_WINDOW_MS)
      return ua.s;
    if (eventT - ua.t > CAUSE_WINDOW_MS)
      return;
  }
  return;
}
function describeTarget(target) {
  if (macro)
    return safe(() => replayTarget(target), {});
  if (!target || !(target instanceof Element))
    return {};
  const el = target;
  const out = {};
  out.ref = safe(() => getOrAssignRef(el), "");
  const role = safe(() => getEffectiveRole(el), "");
  if (role)
    out.r = role;
  const name = safe(() => getAccessibleName(el), "");
  if (name)
    out.n = name.slice(0, 80);
  const tag = safe(() => el.tagName.toLowerCase(), "");
  if (tag && !role)
    out.tg = tag;
  return out;
}
function isPasswordLike(el) {
  if (isSensitive(el))
    return true;
  if (!(el instanceof HTMLInputElement))
    return false;
  const type = (el.type || "").toLowerCase();
  if (type === "password")
    return true;
  const autocomplete = (el.autocomplete || "").toLowerCase();
  if (autocomplete.startsWith("cc-"))
    return true;
  const name = (el.name || "").toLowerCase();
  if (/card|cvv|cvc|credit/.test(name))
    return true;
  return false;
}
function maskedValue(el) {
  if (isSensitive(el))
    return SECURE_MASK;
  const len = (el.value || "").length;
  return `***${len}***`;
}
function truncate(s, max) {
  if (s.length <= max)
    return s;
  return s.slice(0, max) + "…";
}
function shouldPersistBody(contentType, body) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("application/json"))
    return true;
  if (ct.includes("+json"))
    return true;
  if (ct.startsWith("text/"))
    return true;
  if (ct.includes("xml"))
    return true;
  if (ct.includes("javascript"))
    return true;
  if (!ct && /^[\[{]/.test(body.trim()))
    return true;
  return false;
}
function redactSensitiveText2(text) {
  return text.replace(/("?(authorization|cookie|set-cookie|access[_-]?token|refresh[_-]?token|csrf|session(id)?|jwt)"?\s*[:=]\s*"?)([^"\s,&}]+)/gi, "$1[REDACTED]").replace(/\beyJ[A-Za-z0-9._-]{20,}\b/g, "[REDACTED_JWT]");
}
function buildBodyPreview(contentType, body) {
  if (!body)
    return null;
  if (!persistBodiesAlways && !shouldPersistBody(contentType, body))
    return null;
  const redacted = redactSensitiveText2(body);
  const truncated = redacted.length > netBodyCap;
  const preview = truncated ? redacted.slice(0, netBodyCap) : redacted;
  return { preview, bytes: body.length, truncated };
}
function targetFromEvent(e) {
  try {
    const path = e.composedPath && e.composedPath() || [];
    if (path.length > 0)
      return path[0] ?? null;
  } catch {}
  return e.target;
}
function makeClickHandler(kind) {
  return (e) => {
    try {
      const me = e;
      const target = targetFromEvent(e);
      const info = describeTarget(target);
      const t = Date.now();
      const sSnapshot = seq;
      emit({
        k: kind,
        ...info,
        x: me.clientX,
        y: me.clientY,
        tr: me.isTrusted,
        ic: e.composed === true,
        ...kind === "click" && me.detail === 0 && me.isTrusted && browsersTurn(pendingEnter) ? { enter: pendingEnter.seq } : {}
      });
      pushUserAction(sSnapshot, t);
    } catch {}
  };
}
function handleInput(e) {
  try {
    const target = targetFromEvent(e);
    if (!(target instanceof Element))
      return;
    const info = describeTarget(target);
    let v = "";
    if (isSensitive(target)) {
      v = SECURE_MASK;
    } else if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      if (target instanceof HTMLInputElement && isPasswordLike(target)) {
        v = maskedValue(target);
      } else {
        v = truncate(target.value || "", valueMax());
      }
    } else if (target.isContentEditable) {
      v = truncate(target.textContent || "", valueMax());
    }
    const t = Date.now();
    const sSnapshot = seq;
    emit({
      k: "input",
      ...info,
      v,
      ...macro ? replayEdit(target) : {},
      tr: e.isTrusted
    });
    pushUserAction(sSnapshot, t);
  } catch {}
}
function handleChange(e) {
  try {
    const target = targetFromEvent(e);
    if (!(target instanceof Element))
      return;
    const info = describeTarget(target);
    let v = "";
    if (isSensitive(target)) {
      v = SECURE_MASK;
    } else if (target instanceof HTMLInputElement) {
      if (isPasswordLike(target)) {
        v = maskedValue(target);
      } else if (target.type === "checkbox" || target.type === "radio") {
        v = target.checked ? "true" : "false";
      } else {
        v = truncate(target.value || "", valueMax());
      }
    } else if (target instanceof HTMLSelectElement) {
      v = truncate(target.value || "", valueMax());
    } else if (target instanceof HTMLTextAreaElement) {
      v = truncate(target.value || "", valueMax());
    }
    const t = Date.now();
    const sSnapshot = seq;
    emit({
      k: "change",
      ...info,
      v,
      ...macro ? replayEdit(target) : {},
      tr: e.isTrusted
    });
    pushUserAction(sSnapshot, t);
  } catch {}
}
function handleSubmit(e) {
  try {
    const target = targetFromEvent(e);
    const info = describeTarget(target);
    const enter = pendingEnter;
    pendingEnter = null;
    const implicit = enter && target === enter.form && e instanceof SubmitEvent && e.isTrusted && !e.submitter && browsersTurn(enter) && ["text", "search"].includes(enter.key.target.type);
    const t = Date.now();
    const sSnapshot = seq;
    emit({
      k: "submit",
      ...info,
      ...implicit ? { enter: enter.seq } : {},
      tr: e.isTrusted
    });
    pushUserAction(sSnapshot, t);
  } catch {}
}
function handleInvalid(e) {
  try {
    const enter = pendingEnter;
    if (!enter || enter.refused || !e.isTrusted || !browsersTurn(enter) || targetFromEvent(e)?.form !== enter.form)
      return;
    enter.refused = true;
    emit({ k: "invalid", enter: enter.seq, tr: true });
  } catch {}
}
function handleKeydown(e) {
  try {
    const ke = e;
    const parts = [];
    if (ke.ctrlKey)
      parts.push("Control");
    if (ke.shiftKey)
      parts.push("Shift");
    if (ke.altKey)
      parts.push("Alt");
    if (ke.metaKey)
      parts.push("Meta");
    parts.push(ke.key);
    const target = targetFromEvent(e);
    const info = describeTarget(target);
    const t = Date.now();
    const sSnapshot = seq;
    pendingEnter = macro && ke.isTrusted && !ke.isComposing && parts.length === 1 && ke.key === "Enter" && target instanceof HTMLInputElement && target.form && ENTER_SENDS.has(target.type) ? { form: target.form, seq: sSnapshot, key: ke } : null;
    const typedCharacter = [...ke.key].length === 1 && !ke.metaKey && (!ke.ctrlKey || ke.altKey);
    const hidden = typedCharacter && target instanceof Element && isPasswordLike(target);
    emit({
      k: "key",
      ...info,
      ...hidden ? {} : { kc: parts.join("+") },
      safe: true,
      ...macro ? replayKey(ke.key, target) : {},
      tr: ke.isTrusted
    });
    if (ke.key === "Enter" || ke.key === "Tab" || ke.key === "Escape" || ke.key.startsWith("Arrow")) {
      pushUserAction(sSnapshot, t);
    }
  } catch {}
}
function handleEnterKeypress(e) {
  const enter = pendingEnter;
  const key = e;
  if (!enter || !key.isTrusted || key.key !== "Enter" || targetFromEvent(e) !== enter.key.target)
    return;
  enter.press = key;
  setTimeout(() => {
    if (pendingEnter === enter)
      pendingEnter = null;
  }, 0);
}
function handleFocusEvent(kind) {
  return (e) => {
    try {
      const target = targetFromEvent(e);
      const info = describeTarget(target);
      emit({
        k: kind,
        ...info,
        tr: e.isTrusted
      });
    } catch {}
  };
}
function handleCopyPaste(kind) {
  return (e) => {
    try {
      const target = targetFromEvent(e);
      const info = describeTarget(target);
      emit({
        k: kind,
        ...info,
        tr: e.isTrusted
      });
    } catch {}
  };
}
function flushScroll() {
  if (!armed)
    return;
  if (scrollAccX === 0 && scrollAccY === 0)
    return;
  emit({
    k: "scroll",
    sx: scrollAccX,
    sy: scrollAccY
  });
  scrollAccX = 0;
  scrollAccY = 0;
  scrollLastEmit = Date.now();
}
function handleScroll(_e) {
  try {
    const now = Date.now();
    scrollAccX = window.scrollX;
    scrollAccY = window.scrollY;
    if (now - scrollLastEmit >= SCROLL_THROTTLE_MS) {
      flushScroll();
    } else if (!scrollFlushTimer) {
      scrollFlushTimer = setTimeout(() => {
        scrollFlushTimer = null;
        flushScroll();
      }, SCROLL_THROTTLE_MS);
    }
  } catch {}
}
function ensureMutationBatch() {
  if (!mutationBatch) {
    mutationBatch = { add: 0, rem: 0, attr: 0, txt: 0, targets: new Set };
  }
  return mutationBatch;
}
function flushMutationBatch() {
  if (!armed)
    return;
  if (!mutationBatch)
    return;
  const batch = mutationBatch;
  mutationBatch = null;
  if (mutationFlushTimer) {
    clearTimeout(mutationFlushTimer);
    mutationFlushTimer = null;
  }
  const total = batch.add + batch.rem + batch.attr + batch.txt;
  if (total === 0)
    return;
  const now = Date.now();
  const cause = findCause(now);
  emit({
    k: "mut",
    c: total,
    add: batch.add,
    rem: batch.rem,
    attr: batch.attr,
    txt: batch.txt,
    tgts: Array.from(batch.targets).slice(0, MUTATION_TARGET_CAP),
    ...cause !== undefined ? { cause } : {}
  });
}
function scheduleMutationFlush() {
  if (mutationFlushTimer)
    return;
  mutationFlushTimer = setTimeout(() => {
    mutationFlushTimer = null;
    flushMutationBatch();
  }, MUTATION_DEBOUNCE_MS);
}
function onMutations(mutations) {
  if (!armed)
    return;
  try {
    const batch = ensureMutationBatch();
    for (const m of mutations) {
      if (m.type === "childList") {
        batch.add += m.addedNodes.length;
        batch.rem += m.removedNodes.length;
      } else if (m.type === "attributes") {
        batch.attr += 1;
      } else if (m.type === "characterData") {
        batch.txt += 1;
      }
      if (batch.targets.size < MUTATION_TARGET_CAP) {
        const t = m.target;
        if (t instanceof Element) {
          const ref = safe(() => getOrAssignRef(t), "");
          if (ref)
            batch.targets.add(ref);
        }
      }
    }
    scheduleMutationFlush();
  } catch {}
}
function onInterceptorNet(e) {
  if (!armed)
    return;
  try {
    const detail = e.detail;
    if (!detail)
      return;
    const bodyLen = typeof detail.body === "string" ? detail.body.length : 0;
    const now = Date.now();
    const cause = findCause(now);
    if (macro) {
      if (macro.network)
        emit({ k: detail.type === "xhr" ? "xhr" : "fetch", u: truncate(maskUrl((detail.url || "").slice(0, 2000)), 512), m: detail.method || "GET", st: detail.status, ...cause !== undefined ? { cause } : {} });
      return;
    }
    const contentType = truncate(detail.contentType || "", 120);
    const preview = persistBodiesAlways || cause !== undefined ? buildBodyPreview(detail.contentType || "", detail.body || "") : null;
    emit({
      k: detail.type === "xhr" ? "xhr" : "fetch",
      u: truncate(detail.url || "", 512),
      m: detail.method || "GET",
      st: detail.status,
      bz: bodyLen,
      ...contentType ? { ct: contentType } : {},
      ...preview ? { bp: preview.preview, bt: preview.bytes, trn: preview.truncated || detail.truncated === true } : {},
      ...cause !== undefined ? { cause } : {}
    });
  } catch {}
}
function onInterceptorSse(e) {
  if (!armed || macro)
    return;
  try {
    const detail = e.detail;
    if (!detail)
      return;
    const chunkLen = typeof detail.chunk === "string" ? detail.chunk.length : 0;
    const now = Date.now();
    const cause = findCause(now);
    emit({
      k: "sse",
      u: truncate(detail.url || "", 512),
      bz: chunkLen,
      ...cause !== undefined ? { cause } : {}
    });
  } catch {}
}
function onInterceptorPageComm(e) {
  if (!armed)
    return;
  try {
    emitPageCommDetail(e.detail);
  } catch {}
}
function emitPageCommDetail(rawDetail) {
  if (!armed || macro)
    return;
  const detail = rawDetail;
  if (!detail)
    return;
  const now = Date.now();
  const cause = findCause(now);
  const kind = detail.event || detail.type || "page_comm";
  const payloadPreview = typeof detail.payloadPreview === "string" ? truncate(detail.payloadPreview, netBodyCap) : undefined;
  emit({
    k: kind,
    ...detail.url ? { u: truncate(detail.url, 512) } : {},
    ...detail.method ? { m: detail.method } : {},
    ...detail.direction ? { dir: detail.direction } : {},
    ...detail.socketId ? { skt: detail.socketId } : {},
    ...detail.channelId ? { ch: detail.channelId } : {},
    ...detail.channelName ? { cn: truncate(detail.channelName, 160) } : {},
    ...detail.payloadKind ? { pk: detail.payloadKind } : {},
    ...payloadPreview !== undefined ? { bp: payloadPreview } : {},
    ...typeof detail.payloadBytes === "number" ? { bt: detail.payloadBytes } : {},
    ...detail.payloadEncoding ? { enc: detail.payloadEncoding } : {},
    ...detail.returnValue !== undefined ? { rv: detail.returnValue } : {},
    ...detail.truncated === true || payloadPreview && payloadPreview.length >= netBodyCap ? { trn: true } : {},
    ...typeof detail.code === "number" ? { code: detail.code } : {},
    ...detail.reason ? { reason: truncate(detail.reason, 240) } : {},
    ...typeof detail.wasClean === "boolean" ? { clean: detail.wasClean } : {},
    ...typeof detail.readyState === "number" ? { rs: detail.readyState } : {},
    ...detail.error ? { err: truncate(detail.error, 240) } : {},
    ...cause !== undefined ? { cause } : {},
    tr: false
  });
}
function drainBufferedPageComm(startedAt) {
  const pageCommSnapshot = globalThis.__interceptorPageCommSnapshot;
  if (typeof pageCommSnapshot !== "function")
    return;
  for (const entry of pageCommSnapshot()) {
    if (typeof entry.timestamp === "number" && entry.timestamp < startedAt)
      continue;
    emitPageCommDetail(entry);
  }
}
function attach2(type, fn, opts) {
  document.addEventListener(type, fn, opts);
  attachedListeners.push({ type, fn, opts });
}
function arm(newSessionId, _startedAt, opts) {
  if (armed)
    return;
  armed = true;
  macro = opts?.macro ?? null;
  forgetTarget();
  sessionId = newSessionId;
  seq = 0;
  recentUserActions.length = 0;
  mutationBatch = null;
  if (mutationFlushTimer) {
    clearTimeout(mutationFlushTimer);
    mutationFlushTimer = null;
  }
  scrollAccX = 0;
  scrollAccY = 0;
  scrollLastEmit = 0;
  persistBodiesAlways = Boolean(opts?.persistBodies);
  netBodyCap = typeof opts?.bodyCapBytes === "number" && opts.bodyCapBytes > 0 ? opts.bodyCapBytes : NET_BODY_PREVIEW_CAP_DEFAULT;
  const captureOpts = { capture: true, passive: true };
  attach2("click", makeClickHandler("click"), captureOpts);
  attach2("dblclick", makeClickHandler("dblclick"), captureOpts);
  attach2("contextmenu", makeClickHandler("rclick"), captureOpts);
  attach2("input", handleInput, captureOpts);
  attach2("change", handleChange, captureOpts);
  attach2("submit", handleSubmit, captureOpts);
  attach2("keydown", handleKeydown, captureOpts);
  if (macro) {
    attach2("keypress", handleEnterKeypress, captureOpts);
    attach2("invalid", handleInvalid, captureOpts);
  }
  attach2("focus", handleFocusEvent("focus"), captureOpts);
  attach2("blur", handleFocusEvent("blur"), captureOpts);
  attach2("copy", handleCopyPaste("copy"), captureOpts);
  attach2("paste", handleCopyPaste("paste"), captureOpts);
  attach2("scroll", handleScroll, captureOpts);
  document.addEventListener(CH.net, onInterceptorNet);
  document.addEventListener(CH.sse, onInterceptorSse);
  document.addEventListener(CH.pageComm, onInterceptorPageComm);
  drainBufferedPageComm(_startedAt);
  mutationObserver = new MutationObserver(onMutations);
  if (document.documentElement) {
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true
    });
  }
}
function disarm() {
  if (!armed)
    return { evt: 0, mut: 0, net: 0 };
  flushMutationBatch();
  flushScroll();
  for (const l of attachedListeners) {
    try {
      document.removeEventListener(l.type, l.fn, l.opts);
    } catch {}
  }
  attachedListeners.length = 0;
  try {
    document.removeEventListener(CH.net, onInterceptorNet);
  } catch {}
  try {
    document.removeEventListener(CH.sse, onInterceptorSse);
  } catch {}
  try {
    document.removeEventListener(CH.pageComm, onInterceptorPageComm);
  } catch {}
  if (mutationObserver) {
    try {
      mutationObserver.disconnect();
    } catch {}
    mutationObserver = null;
  }
  if (mutationFlushTimer) {
    clearTimeout(mutationFlushTimer);
    mutationFlushTimer = null;
  }
  if (scrollFlushTimer) {
    clearTimeout(scrollFlushTimer);
    scrollFlushTimer = null;
  }
  const counts = { evt: seq, mut: 0, net: 0 };
  armed = false;
  macro = null;
  pendingEnter = null;
  sessionId = "";
  seq = 0;
  recentUserActions.length = 0;
  return counts;
}
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object")
    return;
  if (msg.type === "monitor_arm") {
    try {
      arm(msg.sessionId, msg.startedAt || Date.now(), {
        persistBodies: msg.persistBodies === true,
        bodyCapBytes: typeof msg.bodyCapBytes === "number" ? msg.bodyCapBytes : undefined,
        macro: msg.macro && typeof msg.macro === "object" ? { network: msg.macro.network === true } : undefined
      });
      sendResponse({ success: true, armed: true, hidesPasswords: true });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "monitor_disarm") {
    try {
      const counts = disarm();
      sendResponse({ success: true, counts });
    } catch (err) {
      sendResponse({ success: false, error: err.message });
    }
    return true;
  }
  if (msg.type === "monitor_ping") {
    sendResponse({ success: true, armed, sessionId });
    return true;
  }
});

// extension/src/background/read-actions.ts
var READ_ACTIONS = new Set([
  "get_a11y_tree",
  "extract_text",
  "extract_html",
  "extract_markdown",
  "page_info",
  "painted_frames",
  "query",
  "query_one",
  "count",
  "exists",
  "table_data",
  "find_element",
  "forms",
  "links",
  "images",
  "meta",
  "modals",
  "panels",
  "regions",
  "rect",
  "what_at",
  "get_focus",
  "get_page_dimensions",
  "get_state",
  "attr_get",
  "style_get",
  "selection_get",
  "semantic_resolve",
  "diff",
  "wait",
  "wait_for",
  "wait_stable",
  "late_timers",
  "wait_condition",
  "condition_check",
  "dom_screenshot",
  "storage_read",
  "clipboard_read",
  "scene_list",
  "scene_selected",
  "scene_text",
  "scene_profile",
  "scene_hit",
  "scene_slide_list",
  "scene_slide_current",
  "scene_notes",
  "scene_render",
  "scene_cursor",
  "screenshot",
  "screenshot_background",
  "page_capture",
  "ocr",
  "nav_status",
  "canvas_list",
  "canvas_read",
  "canvas_status",
  "canvas_log",
  "canvas_objects",
  "canvas_model",
  "canvas_routes",
  "canvas_ocr",
  "canvas_diff",
  "cookies_get",
  "net_log",
  "net_headers",
  "sse_log",
  "sse_streams",
  "sse_chunk",
  "page_comm_log",
  "page_comm_status",
  "network_log",
  "frames_list",
  "frames_read_tree",
  "frames_find",
  "tab_zoom_get",
  "capabilities",
  "cdp_tree",
  "dom_quiet",
  "input_watch",
  "input_watch_read"
]);
var TAB_FREE_ACTIONS = new Set([
  "cookies_set",
  "cookies_delete",
  "history_search",
  "history_visits",
  "history_delete",
  "history_delete_range",
  "history_delete_all",
  "bookmark_tree",
  "bookmark_search",
  "bookmark_create",
  "bookmark_delete",
  "bookmark_update",
  "downloads_start",
  "downloads_search",
  "downloads_cancel",
  "downloads_pause",
  "downloads_resume",
  "session_list",
  "session_restore",
  "notification_create",
  "notification_clear",
  "browsing_data_remove",
  "headers_modify",
  "headers_modify_scoped",
  "keepawake",
  "idle_state"
]);
function isReadAction(type) {
  return READ_ACTIONS.has(type);
}

// extension/src/content.ts
init_page_channel();

// extension/src/content/tree-lines.ts
var lastTreeRead = new Map;
var REF_LINE = /\[e\d+(?:_\d+)?[\]|]/;
var refOf = (line) => /\[(e\d+(?:_\d+)?)[\]|]/.exec(line)?.[1];
var refLines = (tree) => tree.split(`
`).map((l) => l.trim()).filter((l) => REF_LINE.test(l));
function newTreeLines(scope, format, tree, inFormat) {
  const lines = refLines(tree);
  const prior = lastTreeRead.get(scope);
  lastTreeRead.set(scope, { format, lines: new Set(lines) });
  if (!prior)
    return null;
  if (prior.format === format)
    return lines.filter((l) => !prior.lines.has(l));
  if (!inFormat)
    return null;
  const fresh = new Set(refLines(inFormat(prior.format)).filter((l) => !prior.lines.has(l)).map(refOf));
  return lines.filter((l) => fresh.has(refOf(l)));
}

// extension/src/content/snapshot-diff.ts
init_sensitive();
init_ref_registry();
init_a11y_tree();
init_element_tree();
var lastSnapshot = [];
var lastTextLines = null;
var TEXT_LINE_CAP = 4000;
var TEXT_LINE_CHARS = 200;
var TEXT_DIFF_CAP = 200;
function visibleTextLines() {
  if (!document.body)
    return [];
  const lines = [];
  for (const raw of safeText(document.body, true).split(`
`)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line)
      continue;
    lines.push(line.length > TEXT_LINE_CHARS ? `${line.slice(0, TEXT_LINE_CHARS)}…` : line);
    if (lines.length >= TEXT_LINE_CAP)
      break;
  }
  return lines;
}
function computeTextDiff() {
  if (lastTextLines === null)
    return null;
  const current = visibleTextLines();
  const count = new Map;
  for (const line of lastTextLines)
    count.set(line, (count.get(line) ?? 0) + 1);
  const added = [];
  for (const line of current) {
    const n = count.get(line) ?? 0;
    if (n > 0)
      count.set(line, n - 1);
    else
      added.push(line);
  }
  const removed = [];
  for (const [line, n] of count)
    for (let i = 0;i < n; i++)
      removed.push(line);
  lastTextLines = current;
  return { textAdded: added.slice(0, TEXT_DIFF_CAP), textRemoved: removed.slice(0, TEXT_DIFF_CAP), textAddedTotal: added.length, textRemovedTotal: removed.length };
}
function cacheSnapshot() {
  const entries = [];
  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref();
    if (!el || !el.isConnected)
      continue;
    entries.push({
      refId,
      role: getEffectiveRole(el),
      name: getAccessibleName(el),
      value: safeValue(el).slice(0, 40),
      states: getRelevantAttrs(el)
    });
  }
  lastSnapshot = entries;
  lastTextLines = visibleTextLines();
}
function computeSnapshotDiff() {
  if (lastSnapshot.length === 0) {
    return { success: false, error: "no previous snapshot — run 'interceptor tree' first" };
  }
  const oldMap = new Map(lastSnapshot.map((e) => [e.refId, e]));
  const current = [];
  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref();
    if (!el || !el.isConnected)
      continue;
    current.push({
      refId,
      role: getEffectiveRole(el),
      name: getAccessibleName(el),
      value: safeValue(el).slice(0, 40),
      states: getRelevantAttrs(el)
    });
  }
  const newMap = new Map(current.map((e) => [e.refId, e]));
  const changes = [];
  for (const [id] of oldMap) {
    if (!newMap.has(id))
      changes.push(`- ${id} (removed)`);
  }
  for (const [id, cur] of newMap) {
    const old = oldMap.get(id);
    if (!old) {
      changes.push(`+ ${id} ${cur.role} "${cur.name}" (new)`);
    } else {
      if (old.value !== cur.value)
        changes.push(`~ ${id} value: "${old.value}" → "${cur.value}"`);
      if (old.states !== cur.states)
        changes.push(`~ ${id} states: ${old.states} → ${cur.states}`);
      if (old.name !== cur.name)
        changes.push(`~ ${id} name: "${old.name}" → "${cur.name}"`);
    }
  }
  lastSnapshot = current;
  return { success: true, data: changes.length ? changes.join(`
`) : "no changes" };
}

// extension/src/content.ts
init_ref_registry();
init_a11y_tree();

// extension/src/content/state.ts
init_sensitive();
init_element_discovery();
init_element_tree();
init_ref_registry();
init_a11y_tree();
function getPageState(full = false) {
  setDomDirty(false);
  const elements = getInteractiveElements();
  const tree = buildElementTree(elements);
  const scrollY2 = window.scrollY;
  const scrollHeight = document.documentElement.scrollHeight;
  const viewportHeight = window.innerHeight;
  const active = document.activeElement;
  let focusedStr = "none";
  if (active && active !== document.body && active !== document.documentElement) {
    const fRef = getOrAssignRef(active);
    const fRole = getEffectiveRole(active);
    const fName = getAccessibleName(active);
    focusedStr = `${fRef} ${fRole || active.tagName.toLowerCase()} "${fName}"`;
  }
  const state = {
    url: location.href,
    title: document.title,
    elementTree: tree,
    focused: focusedStr,
    scrollPosition: { y: scrollY2, height: scrollHeight, viewportHeight },
    timestamp: Date.now()
  };
  if (full) {
    state.staticText = safeText(document.body, true).slice(0, 5000);
  }
  cacheSnapshot();
  return { success: true, data: state };
}

// extension/src/content.ts
init_input_simulation();

// extension/src/content/actions/scroll.ts
init_input_simulation();
async function handleScroll2(action) {
  const dir = action.direction;
  const amount = action.amount || window.innerHeight * 0.8;
  switch (dir) {
    case "up":
      window.scrollBy(0, -amount);
      break;
    case "down":
      window.scrollBy(0, amount);
      break;
    case "top":
      window.scrollTo(0, 0);
      break;
    case "bottom":
      window.scrollTo(0, document.documentElement.scrollHeight);
      break;
  }
  return { success: true };
}
async function handleScrollAbsolute(action) {
  window.scrollTo(0, action.y);
  return { success: true };
}
async function handleScrollTo(action) {
  const el = resolveElement(action.index, action.ref);
  if (!el)
    return staleElementError(action, "scrolled to");
  el.scrollIntoView({ block: "center", behavior: "instant" });
  if (action.verify !== true)
    return { success: true };
  return inView(el) ? { success: true, data: "scrolled into view" } : { success: false, error: "the element could not be brought into view (it has no size, it is hidden, or a container hides it)" };
}
function drawnParent(el) {
  if (el.assignedSlot)
    return el.assignedSlot;
  if (el.parentElement)
    return el.parentElement;
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
function containsPositioned(style) {
  const set = (v) => !!v && v !== "none" && v !== "auto" && v !== "normal";
  return set(style.transform) || set(style.translate) || set(style.rotate) || set(style.scale) || set(style.offsetPath) || style.transformStyle === "preserve-3d" || set(style.perspective) || set(style.filter) || set(style.backdropFilter) || /paint|layout|strict|content/.test(style.contain ?? "") || /transform|translate|rotate|scale|offset-path|perspective|filter/.test(style.willChange ?? "") || set(style.containerType);
}
function clipEdges(el, style) {
  const box = el.getBoundingClientRect();
  const margin = style.getPropertyValue("overflow-clip-margin");
  const extra = parseFloat(margin.match(/[\d.]+px/)?.[0] ?? "0");
  const inset = (side, overflow) => {
    const width = (prop) => parseFloat(style.getPropertyValue(prop)) || 0;
    const border = width(`border-${side}-width`);
    if (overflow !== "clip")
      return border;
    if (margin.includes("border-box"))
      return -extra;
    return border + (margin.includes("content-box") ? width(`padding-${side}`) : 0) - extra;
  };
  let left = inset("left", style.overflowX), right = inset("right", style.overflowX);
  let top = inset("top", style.overflowY), bottom = inset("bottom", style.overflowY);
  if (!left && !right && !top && !bottom)
    return box;
  let x = el.currentCSSZoom ?? 1, y = x;
  for (let p = el;p; p = drawnParent(p)) {
    const s = p === el ? style : getComputedStyle(p);
    if (s.transform && s.transform !== "none") {
      const m = new DOMMatrixReadOnly(s.transform);
      if (!m.b && !m.c) {
        x *= m.a;
        y *= m.d;
      }
    }
    if (s.scale && s.scale !== "none") {
      const [sx, sy = sx] = s.scale.split(" ").map(Number);
      x *= sx;
      y *= sy;
    }
  }
  if (x < 0)
    [left, right] = [right, left];
  if (y < 0)
    [top, bottom] = [bottom, top];
  return {
    left: box.left + left * Math.abs(x),
    right: box.right - right * Math.abs(x),
    top: box.top + top * Math.abs(y),
    bottom: box.bottom - bottom * Math.abs(y)
  };
}
function inView(el) {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0)
    return false;
  const own = getComputedStyle(el);
  if (own.visibility === "hidden" || own.visibility === "collapse")
    return false;
  let top = 0, left = 0, { innerHeight: bottom, innerWidth: right } = window;
  let position = own.position;
  for (let p = drawnParent(el);p; p = drawnParent(p)) {
    const style = getComputedStyle(p);
    const positioned = !!style.position && style.position !== "static";
    if (position === "fixed" && !containsPositioned(style))
      continue;
    if (position === "absolute" && !positioned && !containsPositioned(style))
      continue;
    position = style.position;
    const paint = /paint|strict|content/.test(style.contain ?? "");
    const clipsY = paint || !!style.overflowY && style.overflowY !== "visible", clipsX = paint || !!style.overflowX && style.overflowX !== "visible";
    if (!clipsX && !clipsY)
      continue;
    const box = clipEdges(p, style);
    if (clipsY) {
      top = Math.max(top, box.top);
      bottom = Math.min(bottom, box.bottom);
    }
    if (clipsX) {
      left = Math.max(left, box.left);
      right = Math.min(right, box.right);
    }
  }
  const e = 1 / 32;
  return bottom > top && right > left && r.bottom > top + e && r.top < bottom - e && r.right > left + e && r.left < right - e;
}
async function handleGetPageDimensions(_action) {
  return {
    success: true,
    data: {
      scrollHeight: document.documentElement.scrollHeight,
      scrollWidth: document.documentElement.scrollWidth,
      viewportHeight: window.innerHeight,
      viewportWidth: window.innerWidth,
      scrollY: window.scrollY,
      scrollX: window.scrollX,
      devicePixelRatio: window.devicePixelRatio
    }
  };
}

// extension/src/content/actions/wait.ts
init_input_simulation();
init_deep_query();

// extension/src/content/data/page-text.ts
init_sensitive();
init_a11y_tree();
var GUTTER_MIN_OWN_LINES = 5;
var GUTTER_MIN_INLINE = 10;
function dropLineNumberGutters(text) {
  const parts = text.split(/(\s+)/);
  const drop = new Set;
  let run = [];
  let next = NaN;
  const flush = () => {
    if (run.length >= GUTTER_MIN_OWN_LINES) {
      const ownLines = run.slice(1).every((i) => parts[i - 1].includes(`
`));
      if (ownLines || run.length >= GUTTER_MIN_INLINE) {
        for (const i of run) {
          drop.add(i);
          drop.add(i + 1);
        }
      }
    }
    run = [];
  };
  for (let i = 0;i < parts.length; i += 2) {
    const token = parts[i];
    const n = /^\d{1,7}$/.test(token) ? Number(token) : NaN;
    if (Number.isNaN(n)) {
      flush();
      continue;
    }
    if (run.length && n !== next)
      flush();
    run.push(i);
    next = n + 1;
  }
  flush();
  if (!drop.size)
    return text;
  return parts.filter((_, i) => !drop.has(i)).join("").replace(/\n{3,}/g, `

`);
}
var squash = (s) => s.replace(/\s+/g, " ").trim();
function rendersWhole(text, value) {
  const glue = /[\p{L}\p{M}\p{N}_]/u;
  for (let at = text.indexOf(value);at !== -1; at = text.indexOf(value, at + 1)) {
    const end = at + value.length;
    const before = Array.from(text.slice(Math.max(0, at - 2), at)).pop() ?? "";
    const after = Array.from(text.slice(end, end + 2))[0] ?? "";
    if (!glue.test(before) && !glue.test(after))
      return true;
  }
  return false;
}
function readOnlyTextBoxes(root) {
  const boxes = root.tagName === "TEXTAREA" ? [root] : Array.from(root.querySelectorAll("textarea"));
  return boxes.filter((box) => isReadOnlyTextBox(box) && !isSensitive(box) && textBoxVisible(box) && box.value.trim());
}
var LINE_NUMBERS = ".react-line-numbers, .line-numbers, .cm-lineNumbers";
var CODE = "pre, code, textarea, td.code, div.code";
function isCode(el) {
  const code = el?.matches(CODE) ? el : el?.querySelector(CODE);
  if (!el || !code || squash(el.textContent ?? "") !== squash(code.textContent ?? ""))
    return false;
  return code.tagName !== "TEXTAREA" || isReadOnlyTextBox(code) || code.value.includes(`
`);
}
function besideCode(gutter) {
  if (gutter.closest("pre, code"))
    return true;
  let own = gutter;
  while (own.parentElement?.childElementCount === 1)
    own = own.parentElement;
  return isCode(own.previousElementSibling) || isCode(own.nextElementSibling);
}
function readableText(root, rendered = false) {
  let text = safeText(root, rendered);
  for (const gutter of Array.from(root.querySelectorAll(`${LINE_NUMBERS}, .gutter`))) {
    if (!gutter.matches(LINE_NUMBERS) && !besideCode(gutter))
      continue;
    if (!textBoxVisible(gutter))
      continue;
    const numbers = safeText(gutter, rendered).trim();
    if (!numbers || !/^[\d\s]+$/.test(numbers) || dropLineNumberGutters(numbers).trim())
      continue;
    const start = text.indexOf(numbers);
    if (start < 0 || start !== text.lastIndexOf(numbers))
      continue;
    const end = start + numbers.length;
    if (/\d/.test(text[start - 1] ?? "") || /\d/.test(text[end] ?? ""))
      continue;
    text = text.slice(0, start) + text.slice(end);
  }
  const seen = squash(text);
  for (const box of readOnlyTextBoxes(root)) {
    if (rendersWhole(seen, squash(box.value)))
      continue;
    const name = getAccessibleName(box).replace(/\s+/g, " ").trim().slice(0, 60);
    text += `${text.trim() ? `

` : ""}[read-only text box${name ? ` "${name}"` : ""}]
${box.value}`;
  }
  return text;
}

// extension/src/content/actions/wait.ts
async function handleWait(action) {
  await new Promise((r) => setTimeout(r, action.ms));
  return { success: true };
}
async function handleWaitFor(action) {
  const selector = action.selector;
  const timeout = action.timeout || 1e4;
  const el = await waitForElement(selector, timeout);
  return el ? { success: true, data: `found: ${selector}` } : { success: false, error: `timeout waiting for: ${selector}` };
}
async function handleWaitStable(action) {
  const debounceMs = action.ms || 200;
  const timeoutMs = action.timeout || 5000;
  const stableResult = await waitForDomStable(debounceMs, timeoutMs);
  return { success: true, data: stableResult };
}
async function handleLateTimers() {
  await new Promise((resolve) => setTimeout(resolve, 10));
  return { success: true };
}
var quietObserver = null;
var lastMutation2 = 0;
var mutations = 0;
var idleTimer = null;
var QUIET_OBSERVER_IDLE_MS = 30000;
function disconnectQuietObserver() {
  quietObserver?.disconnect();
  quietObserver = null;
  if (idleTimer)
    clearTimeout(idleTimer);
  idleTimer = null;
}
function handleDomQuiet(action, now = performance.now(), pageLast = getLastMutation()) {
  if (action.stop) {
    if (quietObserver && !idleTimer)
      idleTimer = setTimeout(disconnectQuietObserver, QUIET_OBSERVER_IDLE_MS);
    return { success: true };
  }
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (!quietObserver) {
    mutations = 0;
    lastMutation2 = Math.max(lastMutation2, pageLast);
    quietObserver = new MutationObserver((records) => {
      mutations += records.length;
      lastMutation2 = performance.now();
    });
    quietObserver.observe(document.body ?? document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  }
  lastMutation2 = Math.max(lastMutation2, pageLast);
  return { success: true, data: { quietMs: Math.max(0, now - lastMutation2), mutations } };
}
function handleConditionCheck(action) {
  const kind = action.kind;
  const needle = String(action.text ?? "").toLowerCase();
  const containsText = () => (document.body?.innerText ?? document.documentElement?.textContent ?? "").toLowerCase().includes(needle) || !!document.body && readOnlyTextBoxes(document.body).some((box) => box.value.toLowerCase().includes(needle));
  try {
    switch (kind) {
      case "text": {
        const met = containsText();
        return { success: true, data: { met, observed: met ? `found "${action.text}"` : `"${action.text}" not on the page` } };
      }
      case "gone": {
        const met = !containsText();
        return { success: true, data: { met, observed: met ? `"${action.text}" is not on the page` : `"${action.text}" is still on the page` } };
      }
      case "selector":
      case "gone_selector": {
        const found = queryAllDeep(action.selector).length;
        const want = typeof action.count === "number" ? action.count : 1;
        const met = kind === "selector" ? found >= want : found === 0;
        return { success: true, data: { met, observed: `${found} match${found === 1 ? "" : "es"} for ${action.selector}`, count: found } };
      }
      default:
        return { success: false, error: `unknown wait condition '${kind}'` };
    }
  } catch (err) {
    return { success: false, error: `invalid selector '${action.selector}': ${err.message}` };
  }
}

// extension/src/content/actions/input-watch.ts
init_element_discovery();
var WATCHED = ["pointerdown", "mousedown", "mouseup", "click", "keydown", "beforeinput", "input"];
var FRAME_TAGS = new Set(["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"]);
var seen = [];
var disarm2 = null;
function targetOf2(x, y) {
  const inRoot = (root) => x !== undefined && y !== undefined ? root.elementFromPoint(x, y) : root.activeElement;
  let el = inRoot(document);
  for (let root = el && getShadowRoot(el);root; root = el && getShadowRoot(el)) {
    const inner = inRoot(root);
    if (!inner || inner === el)
      break;
    el = inner;
  }
  return el;
}
function handleInputWatch(action) {
  disarm2?.();
  const target = targetOf2(action.x, action.y);
  if (!target || FRAME_TAGS.has(target.tagName))
    return { success: true, data: { armed: false } };
  const events = seen = [];
  const note = (e) => {
    if (e.isTrusted)
      events.push(e.type);
  };
  for (const type of WATCHED)
    window.addEventListener(type, note, true);
  const timer = setTimeout(() => disarm2?.(), 1e4);
  disarm2 = () => {
    clearTimeout(timer);
    for (const type of WATCHED)
      window.removeEventListener(type, note, true);
    disarm2 = null;
  };
  return { success: true, data: { armed: true } };
}
function handleInputWatchRead() {
  return { success: true, data: { ...disarm2 ? { events: [...seen] } : {}, hidden: document.visibilityState === "hidden" } };
}

// extension/src/content/actions/drag.ts
init_input_simulation();
async function handleDrag(action) {
  const found = targetOf(action, "dragged");
  if (!(found instanceof Element))
    return found;
  const el = found;
  scrollIntoViewIfNeeded(el);
  const dragRect = el.getBoundingClientRect();
  const fromX = dragRect.left + action.fromX;
  const fromY = dragRect.top + action.fromY;
  const toX = dragRect.left + action.toX;
  const toY = dragRect.top + action.toY;
  const steps = action.steps || 10;
  const duration = action.duration;
  const baseOpts = { bubbles: true, cancelable: true, button: 0 };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...baseOpts, clientX: fromX, clientY: fromY }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...baseOpts, clientX: fromX, clientY: fromY }));
  if (duration) {
    await new Promise((resolve) => {
      let step = 0;
      function tick() {
        step++;
        if (step > steps) {
          resolve();
          return;
        }
        const t = step / steps;
        const cx = fromX + (toX - fromX) * t;
        const cy = fromY + (toY - fromY) * t;
        const mx = (toX - fromX) / steps;
        const my = (toY - fromY) / steps;
        el.dispatchEvent(new PointerEvent("pointermove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
        el.dispatchEvent(new MouseEvent("mousemove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
        setTimeout(tick, duration / steps);
      }
      tick();
    });
  } else {
    for (let i = 1;i <= steps; i++) {
      const t = i / steps;
      const cx = fromX + (toX - fromX) * t;
      const cy = fromY + (toY - fromY) * t;
      const mx = (toX - fromX) / steps;
      const my = (toY - fromY) / steps;
      el.dispatchEvent(new PointerEvent("pointermove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
      el.dispatchEvent(new MouseEvent("mousemove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
    }
  }
  el.dispatchEvent(new PointerEvent("pointerup", { ...baseOpts, clientX: toX, clientY: toY }));
  el.dispatchEvent(new MouseEvent("mouseup", { ...baseOpts, clientX: toX, clientY: toY }));
  return { success: true, data: `dragged from (${action.fromX},${action.fromY}) to (${action.toX},${action.toY}) in ${steps} steps` };
}

// extension/src/content/actions/file.ts
init_page_channel();
init_input_simulation();
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0;i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function findFileInput(el) {
  if (el instanceof HTMLInputElement && el.type === "file")
    return el;
  const inner = el.querySelector?.('input[type="file"]');
  if (inner)
    return inner;
  let anc = el.parentElement;
  let hops = 0;
  while (anc && hops < 5) {
    if (anc instanceof HTMLInputElement && anc.type === "file")
      return anc;
    const found = anc.querySelector?.('input[type="file"]');
    if (found)
      return found;
    anc = anc.parentElement;
    hops++;
  }
  const all = Array.from(document.querySelectorAll('input[type="file"]'));
  if (all.length === 1)
    return all[0];
  return null;
}
function isolatedDrop(target, file) {
  const rect = target.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const base = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y };
  for (const type of ["dragenter", "dragover", "drop"]) {
    const dt = new DataTransfer;
    dt.items.add(file);
    target.dispatchEvent(new DragEvent(type, { ...base, dataTransfer: dt }));
  }
}
function bridgedDrop(target, bytes, name, type) {
  return new Promise((resolve) => {
    const rect = target.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const blob = new Blob([bytes.buffer], { type: type || "application/octet-stream" });
    const blobUrl = URL.createObjectURL(blob);
    const id = "fd_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    let settled = false;
    const finish = (ok) => {
      if (settled)
        return;
      settled = true;
      target.removeEventListener(CH.fileDropAck, onAck, true);
      clearTimeout(timer);
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
      resolve(ok);
    };
    const onAck = (e) => {
      const detail = e.detail;
      if (!detail || detail.id !== id)
        return;
      finish(detail.ok === true);
    };
    target.addEventListener(CH.fileDropAck, onAck, true);
    const timer = setTimeout(() => finish(false), 3000);
    target.dispatchEvent(new CustomEvent(CH.fileDrop, {
      bubbles: true,
      detail: { id, blobUrl, name, type, x, y }
    }));
  });
}
function anyInputHasFiles() {
  for (const inp of Array.from(document.querySelectorAll('input[type="file"]'))) {
    if (inp.files && inp.files.length > 0)
      return true;
  }
  return false;
}
function nameVisibleIn(scope, needle) {
  return (scope.textContent || "").toLowerCase().includes(needle);
}
function verifyUploaded(target, fileName, nameAlreadyPresent) {
  return new Promise((resolve) => {
    const started = Date.now();
    const needle = fileName.toLowerCase();
    const scope = target.closest("form") || document.body;
    const check = () => {
      if (anyInputHasFiles())
        return true;
      if (!nameAlreadyPresent && needle && nameVisibleIn(scope, needle))
        return true;
      return false;
    };
    const tick = () => {
      if (check())
        return resolve(true);
      if (Date.now() - started > 1500)
        return resolve(false);
      setTimeout(tick, 150);
    };
    tick();
  });
}
function stageForPicker(bytes, name, type) {
  const blob = new Blob([bytes.buffer], { type: type || "application/octet-stream" });
  const blobUrl = URL.createObjectURL(blob);
  let staged = false;
  const onAck = () => {
    staged = true;
  };
  document.addEventListener(CH.stageFileAck, onAck, true);
  try {
    document.dispatchEvent(new CustomEvent(CH.stageFile, { detail: { blobUrl, name, type } }));
  } finally {
    document.removeEventListener(CH.stageFileAck, onAck, true);
  }
  if (staged)
    return true;
  try {
    URL.revokeObjectURL(blobUrl);
  } catch {}
  return false;
}
var chunkBuffers = new Map;
function handleFileUploadChunk(action) {
  const uploadId = String(action.uploadId || "");
  const seq = Number(action.seq);
  const total = Number(action.total);
  const chunk = typeof action.chunk === "string" ? action.chunk : "";
  if (!uploadId || !Number.isInteger(seq) || !Number.isInteger(total) || total <= 0) {
    return { success: false, error: "file_upload_chunk: malformed chunk header" };
  }
  let buf = chunkBuffers.get(uploadId);
  if (!buf) {
    buf = { parts: new Array(total).fill(null), total };
    chunkBuffers.set(uploadId, buf);
  }
  if (seq < 0 || seq >= buf.total) {
    return { success: false, error: `file_upload_chunk: seq ${seq} out of range 0..${buf.total - 1}` };
  }
  buf.parts[seq] = chunk;
  const received = buf.parts.reduce((n, p) => n + (p !== null ? 1 : 0), 0);
  return { success: true, data: { buffered: received, of: buf.total } };
}
async function handleFileUpload(action) {
  let dataBase64;
  if (typeof action.dataBase64 === "string") {
    dataBase64 = action.dataBase64;
  } else if (typeof action.uploadId === "string") {
    const buf = chunkBuffers.get(action.uploadId);
    if (!buf)
      return { success: false, error: `file_upload: no buffered chunks for uploadId ${action.uploadId} — the tab may have reloaded mid-upload; retry` };
    if (buf.parts.some((p) => p === null))
      return { success: false, error: `file_upload: missing chunks for uploadId ${action.uploadId}` };
    dataBase64 = buf.parts.join("");
    chunkBuffers.delete(action.uploadId);
  } else {
    return { success: false, error: "file_upload: missing dataBase64" };
  }
  const el = resolveElement(action.index, action.ref);
  if (!el) {
    return { success: false, error: `stale element [${String(action.ref ?? action.index)}] — run interceptor state to refresh` };
  }
  const fileName = String(action.fileName || "file");
  const mimeType = String(action.mimeType || "application/octet-stream");
  let bytes;
  try {
    bytes = base64ToBytes(dataBase64);
  } catch (e) {
    return { success: false, error: `file_upload: invalid base64 (${e.message})` };
  }
  const file = new File([bytes.buffer], fileName, { type: mimeType });
  if (action.picker === true) {
    if (!stageForPicker(bytes, fileName, mimeType)) {
      return { success: false, error: "--picker: this frame has no showOpenFilePicker() shim (a frame from another site, or a browser without the File System Access API); use the element's file input or --dropzone" };
    }
    return {
      success: true,
      data: {
        method: "picker-staged",
        fileName,
        size: bytes.byteLength,
        verified: false,
        note: "file staged for the next window.showOpenFilePicker() — now click the element that opens the file picker"
      }
    };
  }
  const forceDropzone = action.dropzone === true;
  const fileInput = forceDropzone ? null : findFileInput(el);
  if (fileInput) {
    if (fileInput.disabled)
      return { success: false, error: "file_upload: <input type=file> is disabled" };
    const dt = new DataTransfer;
    dt.items.add(file);
    fileInput.files = dt.files;
    if (fileInput.files.length > 0)
      markDocumentEdited();
    fileInput.dispatchEvent(new Event("input", { bubbles: true }));
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    const verified = fileInput.files.length > 0;
    return {
      success: true,
      data: { method: "input", fileName, size: bytes.byteLength, verified, multiple: fileInput.multiple, accept: fileInput.accept || null }
    };
  }
  const target = el;
  const scope = target.closest("form") || document.body;
  const nameAlreadyPresent = nameVisibleIn(scope, fileName.toLowerCase());
  const bridged = await bridgedDrop(target, bytes, fileName, mimeType);
  if (!bridged)
    isolatedDrop(target, file);
  const method = bridged ? "dropzone-trusted" : "dropzone-isolated";
  const verified = await verifyUploaded(target, fileName, nameAlreadyPresent);
  if (verified || !target.isConnected)
    markDocumentEdited();
  return {
    success: true,
    data: {
      method,
      fileName,
      size: bytes.byteLength,
      verified,
      ...verified ? {} : { hint: "the page showed no sign of accepting the drop — the target may not be the dropzone, or it opens a native file picker (retry with --picker)" }
    }
  };
}

// extension/src/content/actions/hover.ts
init_input_simulation();
async function handleHover(action) {
  const el = targetOf(action, "hovered");
  if (!(el instanceof Element))
    return el;
  const hoverFromX = action.fromX;
  const hoverFromY = action.fromY;
  if (hoverFromX !== undefined && hoverFromY !== undefined) {
    const rect = el.getBoundingClientRect();
    const targetX = rect.left + rect.width / 2;
    const targetY = rect.top + rect.height / 2;
    const hoverSteps = action.steps || 5;
    const baseOpts = { bubbles: true, cancelable: true };
    for (let i = 0;i <= hoverSteps; i++) {
      const t = i / hoverSteps;
      const cx = hoverFromX + (targetX - hoverFromX) * t;
      const cy = hoverFromY + (targetY - hoverFromY) * t;
      const mx = (targetX - hoverFromX) / hoverSteps;
      const my = (targetY - hoverFromY) / hoverSteps;
      el.dispatchEvent(new PointerEvent("pointermove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
      el.dispatchEvent(new MouseEvent("mousemove", { ...baseOpts, clientX: cx, clientY: cy, movementX: mx, movementY: my }));
    }
    el.dispatchEvent(new PointerEvent("pointerover", { ...baseOpts, clientX: targetX, clientY: targetY }));
    el.dispatchEvent(new MouseEvent("mouseover", { ...baseOpts, clientX: targetX, clientY: targetY }));
  } else {
    dispatchHoverSequence(el);
  }
  return { success: true };
}

// extension/src/content/actions/focus.ts
init_input_simulation();
init_ref_registry();
init_a11y_tree();
init_sensitive();
init_element_discovery();
function rowRefusal(el) {
  const boxes = codeRowSize(el);
  if (boxes)
    return { success: false, error: `this is one of ${boxes} boxes that take one character each, and --trusted types the whole value into one; nothing was typed. Leave out --trusted: a row in one line is filled then` };
}
async function handleFocus(action) {
  const focusedSensitive = action.focused === true && action.sensitive === true;
  const found = focusedSensitive ? document.activeElement : targetOf(action, "focused");
  if (!found)
    return staleElementError(action, "focused");
  if (!(found instanceof Element))
    return found;
  const el = found;
  if (action.sensitive === true) {
    if (el === document.body || el === document.documentElement)
      return { success: false, error: "no focused credential field" };
    const refused = rowRefusal(el);
    if (refused)
      return refused;
  }
  if (!focusedSensitive)
    el.focus();
  if (action.sensitive === true) {
    let active = document.activeElement;
    let focused = active === el;
    while (active && getShadowRoot(active)?.activeElement) {
      active = getShadowRoot(active).activeElement;
      focused ||= active === el;
    }
    if (!focused)
      return { success: false, error: "credential target did not receive focus; nothing typed" };
    if (/^(I?FRAME|FENCEDFRAME|OBJECT|EMBED)$/.test(active.tagName))
      return { success: false, error: "the focus is inside a frame; nothing typed. Name the field by its ref" };
    const refused = active !== el && rowRefusal(active);
    if (refused)
      return refused;
    markSensitive(focusedSensitive ? active : el);
  }
  return { success: true };
}
async function handleBlur(_action) {
  document.activeElement?.blur();
  return { success: true };
}
async function handleGetFocus(_action) {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) {
    return { success: true, data: { focused: null } };
  }
  const focusRef = getOrAssignRef(active);
  const focusRole = getEffectiveRole(active);
  const focusName = getAccessibleName(active);
  const isEditable = active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable || active.getAttribute("role") === "textbox";
  return {
    success: true,
    data: {
      focused: {
        ref: focusRef,
        tag: active.tagName.toLowerCase(),
        role: focusRole,
        name: focusName,
        type: active.type || undefined,
        editable: isEditable
      }
    }
  };
}

// extension/src/content/data/extract.ts
init_sensitive();
init_input_simulation();

// extension/src/content/data/markdown-extract.ts
init_element_discovery();
init_sensitive();
var SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE"]);
var BLOCK_TAGS = new Set(["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "NAV", "FORM", "FIELDSET", "DETAILS", "SUMMARY", "FIGURE", "FIGCAPTION", "ADDRESS", "DD", "DT", "DL"]);
function renderMarkdown(root) {
  const out = walkNode(root);
  return out.replace(/[ \t]+\n/g, `
`).replace(/\n{3,}/g, `

`).replace(/^\s+|\s+$/g, "");
}
function walkNode(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent || "").replace(/\s+/g, " ");
  }
  if (node.nodeType !== Node.ELEMENT_NODE)
    return "";
  const el = node;
  const tag = el.tagName;
  if (SKIP_TAGS.has(tag))
    return "";
  if (!isVisible(el) && tag !== "BODY")
    return "";
  if (isSensitive(el))
    return el.textContent ? SECURE_MASK : "";
  switch (tag) {
    case "H1":
    case "H2":
    case "H3":
    case "H4":
    case "H5":
    case "H6": {
      const level = parseInt(tag[1]);
      const content = inlineChildren(el);
      return content ? `

${"#".repeat(level)} ${content}

` : "";
    }
    case "P": {
      const content = inlineChildren(el);
      return content ? `

${content}

` : "";
    }
    case "BR":
      return `
`;
    case "HR":
      return `

---

`;
    case "PRE":
      return renderPre(el);
    case "BLOCKQUOTE":
      return renderBlockquote(el);
    case "UL":
      return renderList(el, "ul", 0);
    case "OL":
      return renderList(el, "ol", 0);
    case "TABLE":
      return renderTable(el);
    case "STRONG":
    case "B": {
      const c = inlineChildren(el);
      return c ? `**${c}**` : "";
    }
    case "EM":
    case "I": {
      const c = inlineChildren(el);
      return c ? `*${c}*` : "";
    }
    case "CODE": {
      if (el.closest("pre"))
        return safeText(el);
      const c = safeText(el).trim();
      return c ? `\`${c}\`` : "";
    }
    case "A": {
      const href = el.getAttribute("href") || "";
      const text = inlineChildren(el);
      if (!text)
        return "";
      if (!href || href.startsWith("javascript:") || href === "#" || href.startsWith("#"))
        return text;
      return `[${text}](${href})`;
    }
    case "IMG": {
      const alt = (el.getAttribute("alt") || "").trim();
      const src = el.getAttribute("src") || "";
      if (!alt && !src)
        return "";
      return `![${alt}](${src})`;
    }
  }
  let out = "";
  for (const child of el.childNodes)
    out += walkNode(child);
  if (BLOCK_TAGS.has(tag) && out.trim()) {
    if (!out.startsWith(`
`))
      out = `
` + out;
    if (!out.endsWith(`
`))
      out = out + `
`;
  }
  return out;
}
function inlineChildren(el) {
  if (isSensitive(el))
    return el.textContent ? SECURE_MASK : "";
  let out = "";
  for (const child of el.childNodes)
    out += walkNode(child);
  return out.replace(/\s+/g, " ").trim();
}
function renderPre(el) {
  const code = safeText(el).replace(/^\n+|\n+$/g, "");
  if (!code)
    return "";
  const codeEl = el.querySelector("code");
  const lang = codeEl?.className.match(/language-(\S+)/)?.[1] || "";
  return `

\`\`\`${lang}
${code}
\`\`\`

`;
}
function renderBlockquote(el) {
  let inner = "";
  for (const child of el.childNodes)
    inner += walkNode(child);
  inner = inner.replace(/\n{3,}/g, `

`).trim();
  if (!inner)
    return "";
  const quoted = inner.split(`
`).map((l) => l ? `> ${l}` : ">").join(`
`);
  return `

${quoted}

`;
}
function renderList(el, kind, indent) {
  const items = [];
  let idx = 1;
  for (const child of el.children) {
    const childTag = child.tagName;
    if (childTag !== "LI")
      continue;
    if (!isVisible(child))
      continue;
    const parts = renderListItem(child, kind, idx, indent);
    if (parts)
      items.push(parts);
    if (kind === "ol")
      idx++;
  }
  if (!items.length)
    return "";
  return `

${items.join(`
`)}

`;
}
function renderListItem(el, kind, index, indent) {
  const pad = "  ".repeat(indent);
  const bullet = kind === "ul" ? "-" : `${index}.`;
  if (isSensitive(el))
    return el.textContent ? `${pad}${bullet} ${SECURE_MASK}` : "";
  let mainLine = "";
  const nested = [];
  for (const child of el.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE) {
      const c = child;
      if (c.tagName === "UL") {
        const sub = renderList(c, "ul", indent + 1).trim();
        if (sub)
          nested.push(sub);
        continue;
      }
      if (c.tagName === "OL") {
        const sub = renderList(c, "ol", indent + 1).trim();
        if (sub)
          nested.push(sub);
        continue;
      }
    }
    mainLine += walkNode(child);
  }
  mainLine = mainLine.replace(/\s+/g, " ").trim();
  if (!mainLine && !nested.length)
    return "";
  const head = `${pad}${bullet} ${mainLine}`.trimEnd();
  return nested.length ? `${head}
${nested.join(`
`)}` : head;
}
function renderTable(el) {
  const rows = Array.from(el.querySelectorAll("tr"));
  if (!rows.length)
    return "";
  const matrix = [];
  let headerIdx = -1;
  for (let i = 0;i < rows.length; i++) {
    const row = rows[i];
    if (!isVisible(row))
      continue;
    const cells = [];
    let hasTh = false;
    for (const cell of Array.from(row.children)) {
      if (cell.tagName !== "TH" && cell.tagName !== "TD")
        continue;
      if (cell.tagName === "TH")
        hasTh = true;
      const text = inlineChildren(cell).replace(/\|/g, "\\|").replace(/\n/g, " ");
      cells.push(text);
    }
    if (!cells.length)
      continue;
    matrix.push(cells);
    if (hasTh && headerIdx === -1)
      headerIdx = matrix.length - 1;
  }
  if (!matrix.length)
    return "";
  const width = Math.max(...matrix.map((r) => r.length));
  for (const r of matrix)
    while (r.length < width)
      r.push("");
  let header;
  let body;
  if (headerIdx === 0) {
    header = matrix[0];
    body = matrix.slice(1);
  } else {
    header = Array.from({ length: width }, (_, i) => `Col ${i + 1}`);
    body = matrix;
  }
  const sep = Array.from({ length: width }, () => "---");
  const lines = [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`)
  ];
  return `

${lines.join(`
`)}

`;
}

// extension/src/content/data/extract.ts
var DEFAULT_TEXT_MAX_CHARS = 200000;
var DEFAULT_HTML_MAX_CHARS = 200000;
var ELEMENT_MAX_CHARS = 50000;
function withTruncationMarker(text, cap) {
  if (text.length <= cap)
    return text;
  const totalLen = text.length;
  return text.slice(0, cap) + `
... (truncated: showed ${cap} of ${totalLen} chars. To see more: scope with 'read e<ref> --text-only', search with 'find "<term>"', or pass 'maxChars=<n>' in raw action. Do NOT fetch ?action=raw or view-source — raw markup is harder to parse than rendered text.)`;
}
var PLAIN_DOCUMENT = /^(application\/(.+\+)?json|text\/(plain|csv))$/i;
function hiddenRead(doc = document) {
  if (!doc.hidden)
    return {};
  return doc.readyState !== "loading" && PLAIN_DOCUMENT.test(doc.contentType ?? "") ? { hidden: true, plainDocument: true } : { hidden: true };
}
async function handleExtractText(action) {
  const maxChars = typeof action.maxChars === "number" && action.maxChars > 0 ? action.maxChars : DEFAULT_TEXT_MAX_CHARS;
  if (action.index !== undefined || action.ref !== undefined) {
    const el = resolveElement(action.index, action.ref);
    if (!el) {
      const label = String(action.ref ?? action.index ?? "unknown");
      return { success: false, error: `stale element [${label}] — run interceptor state to refresh` };
    }
    const raw = readableText(el).trim();
    return { success: true, data: withTruncationMarker(raw, Math.min(maxChars, ELEMENT_MAX_CHARS)) };
  }
  return { success: true, data: withTruncationMarker(readableText(document.body, true), maxChars), ...hiddenRead() };
}
async function handleExtractMarkdown(action) {
  const maxChars = typeof action.maxChars === "number" && action.maxChars > 0 ? action.maxChars : DEFAULT_TEXT_MAX_CHARS;
  if (action.index !== undefined || action.ref !== undefined) {
    const el = resolveElement(action.index, action.ref);
    if (!el) {
      const label = String(action.ref ?? action.index ?? "unknown");
      return { success: false, error: `stale element [${label}] — run interceptor state to refresh` };
    }
    return { success: true, data: withTruncationMarker(renderMarkdown(el), Math.min(maxChars, ELEMENT_MAX_CHARS)) };
  }
  return { success: true, data: withTruncationMarker(renderMarkdown(document.body), maxChars), ...hiddenRead() };
}
async function handleExtractHtml(action) {
  const maxChars = typeof action.maxChars === "number" && action.maxChars > 0 ? action.maxChars : DEFAULT_HTML_MAX_CHARS;
  if (action.index !== undefined || action.ref !== undefined) {
    const el = resolveElement(action.index, action.ref);
    if (!el) {
      const label = String(action.ref ?? action.index ?? "unknown");
      return { success: false, error: `stale element [${label}] — run interceptor state to refresh` };
    }
    return { success: true, data: withTruncationMarker(safeHtml(el), Math.min(maxChars, ELEMENT_MAX_CHARS)) };
  }
  return { success: true, data: withTruncationMarker(safeHtml(document.documentElement), maxChars) };
}

// extension/src/content/data/query.ts
init_sensitive();
init_input_simulation();
init_ref_registry();
init_deep_query();
async function handleQuery(action) {
  const selector = action.selector;
  const els = queryAllDeep(selector);
  const elements = els.slice(0, 20).map((el, i) => ({
    index: i,
    ref: getOrAssignRef(el),
    tag: el.tagName.toLowerCase(),
    text: safeText(el).trim().slice(0, 80),
    id: el.id || undefined,
    classes: el.className || undefined
  }));
  return {
    success: true,
    data: {
      count: els.length,
      returned: elements.length,
      truncated: elements.length < els.length,
      elements
    }
  };
}
async function handleQueryOne(action) {
  const el = queryOneDeep(action.selector);
  if (!el)
    return { success: false, error: `no element matching: ${action.selector}` };
  return {
    success: true,
    data: {
      tag: el.tagName.toLowerCase(),
      text: safeText(el).trim().slice(0, 200),
      html: safeHtml(el).slice(0, 500),
      id: el.id || undefined,
      rect: el.getBoundingClientRect()
    }
  };
}
async function handleExists(action) {
  const el = queryOneDeep(action.selector);
  return { success: true, data: !!el };
}
async function handleCount(action) {
  const els = queryAllDeep(action.selector);
  return { success: true, data: els.length };
}
async function handleTableData(action) {
  const table = action.index !== undefined ? resolveElement(action.index, action.ref) : queryOneDeep(String(action.selector || "table"));
  if (!table)
    return { success: false, error: "table not found" };
  const rows = [];
  table.querySelectorAll("tr").forEach((tr) => {
    const cells = [];
    tr.querySelectorAll("td, th").forEach((cell) => cells.push(safeText(cell).trim()));
    rows.push(cells);
  });
  return { success: true, data: rows };
}
async function handleAttrGet(action) {
  const el = resolveElementOrSelector(action);
  if (!el)
    return { success: false, error: "element not found" };
  const name = action.name;
  const value = el.getAttribute(name);
  return { success: true, data: name.toLowerCase() === "value" && value && isSensitive(el) ? SECURE_MASK : value };
}
async function handleAttrSet(action) {
  const el = resolveElementOrSelector(action);
  if (!el)
    return { success: false, error: "element not found" };
  el.setAttribute(action.name, action.value);
  return { success: true };
}
async function handleStyleGet(action) {
  const el = resolveElementOrSelector(action);
  if (!el)
    return { success: false, error: "element not found" };
  const computed = getComputedStyle(el);
  if (action.property) {
    return { success: true, data: computed.getPropertyValue(action.property) };
  }
  const props = ["display", "visibility", "color", "backgroundColor", "fontSize", "position", "width", "height", "margin", "padding"];
  const styles = {};
  for (const p of props)
    styles[p] = computed.getPropertyValue(p);
  return { success: true, data: styles };
}

// extension/src/content/data/forms.ts
init_sensitive();
async function handleForms(_action) {
  const forms = document.querySelectorAll("form");
  return {
    success: true,
    data: Array.from(forms).map((f, i) => ({
      index: i,
      action: f.action,
      method: f.method,
      id: f.id || undefined,
      fields: Array.from(f.elements).map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: el.type,
        name: el.name,
        value: safeValue(el).slice(0, 40),
        placeholder: el.placeholder
      }))
    }))
  };
}
async function handleLinks(_action) {
  const links = document.querySelectorAll("a[href]");
  return {
    success: true,
    data: Array.from(links).slice(0, 100).map((a) => ({
      href: a.href,
      text: (a.textContent || "").trim().slice(0, 60)
    }))
  };
}
async function handleImages(_action) {
  const imgs = document.querySelectorAll("img");
  return {
    success: true,
    data: Array.from(imgs).slice(0, 50).map((img) => ({
      src: img.src,
      alt: img.alt,
      width: img.naturalWidth,
      height: img.naturalHeight
    }))
  };
}
async function handleMeta(_action) {
  const metas = document.querySelectorAll("meta");
  const data = {};
  metas.forEach((m) => {
    const key = m.getAttribute("name") || m.getAttribute("property") || m.getAttribute("http-equiv");
    const val = m.getAttribute("content");
    if (key && val)
      data[key] = val.slice(0, 200);
  });
  data["title"] = document.title;
  data["canonical"] = document.querySelector('link[rel="canonical"]')?.href || "";
  data["lang"] = document.documentElement.lang || "";
  return { success: true, data };
}
async function handlePageInfo(_action) {
  return {
    success: true,
    data: {
      url: location.href,
      origin: self.origin,
      title: document.title,
      readyState: document.readyState,
      doctype: document.doctype?.name,
      charset: document.characterSet,
      referrer: document.referrer,
      contentType: document.contentType,
      lastModified: document.lastModified,
      domain: document.domain,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: window.scrollX, y: window.scrollY, maxX: document.documentElement.scrollWidth, maxY: document.documentElement.scrollHeight }
    }
  };
}

// extension/src/content/paint.ts
async function handlePaintedFrames(action) {
  const ms = Math.min(1000, Math.max(50, Number(action.ms) || 300));
  let frames = 0, on = true;
  const count = () => {
    if (on) {
      frames++;
      requestAnimationFrame(count);
    }
  };
  requestAnimationFrame(count);
  await new Promise((resolve) => setTimeout(resolve, ms));
  on = false;
  return { success: true, data: { frames, ms } };
}

// extension/src/content/data/storage.ts
async function handleStorageRead(action) {
  const storageType = action.storageType === "session" ? sessionStorage : localStorage;
  if (action.key) {
    return { success: true, data: storageType.getItem(action.key) };
  }
  const all = {};
  for (let i = 0;i < storageType.length; i++) {
    const key = storageType.key(i);
    all[key] = storageType.getItem(key).slice(0, 200);
  }
  return { success: true, data: all };
}
async function handleStorageWrite(action) {
  const storageType = action.storageType === "session" ? sessionStorage : localStorage;
  storageType.setItem(action.key, action.value);
  return { success: true };
}
async function handleStorageDelete(action) {
  const storageType = action.storageType === "session" ? sessionStorage : localStorage;
  storageType.removeItem(action.key);
  return { success: true };
}

// extension/src/content/data/clipboard.ts
init_input_simulation();
async function handleClipboardRead(_action) {
  const text = await navigator.clipboard.readText();
  return { success: true, data: text };
}
async function handleClipboardWrite(action) {
  await navigator.clipboard.writeText(action.text);
  return { success: true };
}
async function handleSelectionGet(_action) {
  const sel = window.getSelection();
  return { success: true, data: sel?.toString() || "" };
}
async function handleSelectionSet(action) {
  const el = resolveElement(action.index, action.ref);
  if (!el)
    return { success: false, error: `stale element [${action.index}] — run interceptor state to refresh` };
  el.setSelectionRange(action.start, action.end);
  return { success: true };
}

// extension/src/content/inspection/rect.ts
init_input_simulation();
init_element_discovery();
init_a11y_tree();
init_deep_query();
function frameHost(frameId, url) {
  const frames = queryAllDeep("iframe, frame");
  const getFrameId = chrome.runtime.getFrameId;
  if (typeof getFrameId === "function") {
    const exact = frames.find((f) => {
      try {
        return getFrameId(f) === frameId;
      } catch {
        return false;
      }
    });
    if (exact)
      return exact;
  }
  const bySrc = typeof url === "string" ? frames.filter((f) => f.src === url) : [];
  return bySrc.length === 1 ? bySrc[0] : null;
}
async function handleRect(action) {
  const host = typeof action.hostOfFrame === "number";
  const el = host ? frameHost(action.hostOfFrame, action.hostUrl) : resolveElementOrSelector(action);
  if (!el)
    return { success: false, error: host ? "iframe not found" : "element not found" };
  const box = el.getBoundingClientRect();
  const style = host ? getComputedStyle(el) : null;
  const r = {
    left: box.left + (style ? el.clientLeft + (parseFloat(style.paddingLeft) || 0) : 0),
    top: box.top + (style ? el.clientTop + (parseFloat(style.paddingTop) || 0) : 0),
    width: box.width,
    height: box.height,
    bottom: box.bottom,
    right: box.right
  };
  return { success: true, data: {
    top: r.top,
    left: r.left,
    width: r.width,
    height: r.height,
    bottom: r.bottom,
    right: r.right,
    viewportHeight: window.innerHeight,
    pageHidden: document.visibilityState === "hidden"
  } };
}
async function handleRegions(_action) {
  const regionElements = getInteractiveElements();
  const regions = regionElements.map((e) => {
    const rect = e.element.getBoundingClientRect();
    return {
      ref: e.refId,
      role: getEffectiveRole(e.element) || e.tag,
      name: e.text,
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height)
    };
  });
  regions.sort((a, b) => a.y === b.y ? a.x - b.x : a.y - b.y);
  return { success: true, data: regions };
}

// extension/src/content/inspection/modals.ts
init_element_discovery();
init_ref_registry();
init_a11y_tree();
async function handleModals(_action) {
  const modals = [];
  const dialogEls = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
  dialogEls.forEach((el) => {
    if (!isVisible(el))
      return;
    const ref = getOrAssignRef(el);
    const rect = el.getBoundingClientRect();
    const interactiveChildren = el.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"]').length;
    modals.push({
      ref,
      role: getEffectiveRole(el) || "dialog",
      name: getAccessibleName(el),
      rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
      children: interactiveChildren
    });
  });
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const overlays = document.querySelectorAll("*");
  overlays.forEach((el) => {
    if (el.matches('dialog[open], [role="dialog"], [aria-modal="true"]'))
      return;
    const style = getComputedStyle(el);
    if (style.position !== "fixed" && style.position !== "absolute")
      return;
    const z = parseInt(style.zIndex);
    if (isNaN(z) || z < 100)
      return;
    const rect = el.getBoundingClientRect();
    if (rect.width * rect.height > vw * vh * 0.25) {
      const ref = getOrAssignRef(el);
      modals.push({
        ref,
        role: "overlay",
        name: getAccessibleName(el) || el.tagName.toLowerCase(),
        rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
        children: el.querySelectorAll("a, button, input, select, textarea").length
      });
    }
  });
  return { success: true, data: { modals } };
}
async function handlePanels(_action) {
  const panels = [];
  const expandedEls = document.querySelectorAll('[aria-expanded="true"]');
  expandedEls.forEach((el) => {
    if (!isVisible(el))
      return;
    const ref = getOrAssignRef(el);
    const controls = el.getAttribute("aria-controls");
    let contentRef;
    if (controls) {
      const controlledEl = document.getElementById(controls);
      if (controlledEl)
        contentRef = getOrAssignRef(controlledEl);
    }
    panels.push({
      ref,
      role: getEffectiveRole(el) || el.tagName.toLowerCase(),
      name: getAccessibleName(el),
      expanded: true,
      contentRef
    });
  });
  return { success: true, data: { panels } };
}

// extension/src/content/find.ts
init_ref_registry();
init_element_discovery();
init_a11y_tree();
init_input_simulation();
init_sensitive();
function foldForFind(text) {
  const folded = text.toLowerCase().replaceAll(" ", " ");
  if (folded.length === text.length)
    return { folded, span: (start, length) => [start, start + length] };
  const starts = [], ends = [];
  let at = 0;
  for (const ch of text) {
    for (let k = ch.toLowerCase().length;k > 0; k--) {
      starts.push(at);
      ends.push(at + ch.length);
    }
    at += ch.length;
  }
  const clamp = (i) => Math.max(0, Math.min(text.length, i));
  return { folded, span: (start, length) => [clamp(starts[start] ?? start), clamp(ends[start + length - 1] ?? start + length)] };
}
function findRenderedText(renderedText, rawQuery, limit = 10, contextChars = 80) {
  const query = rawQuery.trim();
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 10;
  const matches = [];
  let total = 0;
  if (query.length > 0) {
    const { folded: haystack, span } = foldForFind(renderedText);
    const needle = foldForFind(query).folded;
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const hit = haystack.indexOf(needle, from);
      if (hit === -1)
        break;
      const [start, end] = span(hit, needle.length);
      total++;
      if (matches.length < boundedLimit) {
        const snippetStart = Math.max(0, start - contextChars);
        const snippetEnd = Math.min(renderedText.length, end + contextChars);
        const prefix = snippetStart > 0 ? "…" : "";
        const suffix = snippetEnd < renderedText.length ? "…" : "";
        matches.push({
          start,
          end,
          matchedText: renderedText.slice(start, end),
          snippet: `${prefix}${renderedText.slice(snippetStart, snippetEnd).replace(/\s+/g, " ").trim()}${suffix}`
        });
      }
      from = hit + needle.length;
    }
  }
  return {
    total,
    returned: matches.length,
    truncated: total > matches.length,
    scannedCharacters: renderedText.length,
    scanTruncated: false,
    matches
  };
}
function findAccessibleElements(rawQuery, rawRole, limit = 10) {
  const query = rawQuery.trim().toLowerCase();
  const targetRole = rawRole.trim().toLowerCase();
  const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 10;
  const results = [];
  for (const [refId, weakRef] of refRegistry) {
    const el = weakRef.deref();
    if (!el || !el.isConnected || !isVisible(el))
      continue;
    const effectiveRole = getEffectiveRole(el);
    const accessibleName = getAccessibleName(el);
    const role = effectiveRole.toLowerCase();
    const name = accessibleName.toLowerCase();
    let score = 0;
    if (targetRole && role !== targetRole)
      continue;
    if (targetRole && role === targetRole)
      score += 50;
    if (query) {
      if (name === query)
        score += 100;
      else if (name.includes(query))
        score += 60;
      const id = el.getAttribute("id")?.toLowerCase();
      if (id?.includes(query))
        score += 50;
      const placeholder = el.getAttribute("placeholder")?.toLowerCase();
      if (placeholder?.includes(query))
        score += 40;
      const value = isSensitive(el) ? "" : String(el.value || "").toLowerCase();
      if (value.includes(query))
        score += 30;
    }
    if (score > 0)
      results.push({ refId, role: effectiveRole, name: accessibleName, score });
  }
  results.sort((a, b) => b.score - a.score);
  const matches = results.slice(0, boundedLimit);
  return { total: results.length, returned: matches.length, truncated: results.length > matches.length, matches };
}
async function handleFindElement(action) {
  const query = String(action.query || "").trim();
  if (!query)
    return { success: false, error: "find requires a non-empty query" };
  const role = String(action.role || "");
  const limit = typeof action.limit === "number" ? action.limit : 10;
  const requestedMode = action.mode === "text" || action.mode === "elements" ? action.mode : "hybrid";
  const mode = role ? "elements" : requestedMode;
  const data = { query, mode };
  if (mode !== "elements") {
    data.text = findRenderedText(document.body ? readableText(document.body, true) : "", query, limit);
  }
  if (mode !== "text") {
    assignInteractiveRefs();
    data.elements = findAccessibleElements(query, role, limit);
  }
  return { success: true, data };
}
var NO_EXACT_MATCH = Object.freeze({
  success: false,
  delivered: false,
  error: "no control has exactly that role and name; nothing was sent. Use the control's full name as the page read shows it, or its ref."
});
async function handleSemanticResolve(action) {
  assignInteractiveRefs();
  const match = findBestMatch(action.name, action.role);
  if (!match)
    return { success: false, error: `no element matching ${action.role}:${action.name}` };
  if ("error" in match)
    return match;
  return { success: true, data: { ref: match.refId, role: match.role, name: match.name, score: match.score } };
}
async function handleFindAndClick(action) {
  assignInteractiveRefs();
  const match = findBestMatch(action.name, action.role, action.text);
  if (!match)
    return NO_EXACT_MATCH;
  if ("error" in match)
    return match;
  scrollIntoViewIfNeeded(match.element);
  dispatchClickSequence(match.element, action.x, action.y);
  return { success: true, data: { matched: { ref: match.refId, role: match.role, name: match.name, score: match.score }, actionResult: `clicked [${match.refId}]` } };
}
async function handleFindAndType(action) {
  assignInteractiveRefs();
  const match = findBestMatch(action.name, action.role, action.text);
  if (!match)
    return NO_EXACT_MATCH;
  if ("error" in match)
    return match;
  const typeResult = await handleInputText({ type: "input_text", ref: match.refId, text: action.inputText, clear: action.clear, sensitive: action.sensitive });
  return { ...typeResult, data: { matched: { ref: match.refId, role: match.role, name: match.name, score: match.score }, actionResult: typeResult } };
}
async function handleFindAndCheck(action) {
  assignInteractiveRefs();
  const match = findBestMatch(action.name, action.role, action.text);
  if (!match)
    return NO_EXACT_MATCH;
  if ("error" in match)
    return match;
  const checkResult = await handleCheck({ type: "check", ref: match.refId, checked: action.checked });
  return { ...checkResult, data: { matched: { ref: match.refId, role: match.role, name: match.name, score: match.score }, actionResult: checkResult } };
}

// extension/src/content/scene/adaptive.ts
init_a11y_tree();
init_element_discovery();
init_ops();
init_sensitive();
var sceneRefRegistry = new Map;
var sceneElementToId = new WeakMap;
var sceneRefMeta = new Map;
var nextSceneId = 1;
var cachedDiscovery = null;
function discoveryCacheKey() {
  const structuralCount = document.querySelectorAll('[data-page-id], [role="application"], [role="document"], [role="main"], [contenteditable="true"], canvas, svg').length;
  const active = document.activeElement;
  const activeSig = active ? [active.tagName, active.getAttribute("role") || "", active.getAttribute("aria-label") || "", active.getAttribute("data-hidden-input") || ""].join("|") : "none";
  return [location.href, structuralCount, activeSig].join("::");
}
function isHtmlElement(el) {
  return !!el && el instanceof HTMLElement;
}
function normalizeRect(rect) {
  return `${Math.round(rect.x)}:${Math.round(rect.y)}:${Math.round(rect.w)}:${Math.round(rect.h)}`;
}
function candidateArea(rect) {
  return Math.max(0, rect.w) * Math.max(0, rect.h);
}
function isLikelyWritable(el) {
  if (!isHtmlElement(el))
    return false;
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA")
    return true;
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true")
    return true;
  const role = el.getAttribute("role");
  return role === "textbox" || role === "searchbox" || role === "combobox" || role === "application";
}
function isHiddenProxyInput(el) {
  if (!isHtmlElement(el) || el.tagName !== "INPUT")
    return false;
  const hiddenAttr = el.getAttribute("data-hidden-input");
  const inputMode = el.getAttribute("inputmode");
  const role = el.getAttribute("role");
  return hiddenAttr === "true" || role === "application" && inputMode === "none";
}
function maskSensitiveText(el, text) {
  return text && isSensitive(el) ? SECURE_MASK : text;
}
function readElementText(el) {
  if (!isHtmlElement(el))
    return "";
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA")
    return safeValue(el);
  if (el.isContentEditable || el.getAttribute("contenteditable") === "true") {
    return maskSensitiveText(el, (el.textContent || "").toString());
  }
  const role = el.getAttribute("role");
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return maskSensitiveText(el, (el.textContent || "").toString());
  }
  return maskSensitiveText(el, (getAccessibleName(el) || el.getAttribute("aria-label") || el.textContent || "").toString());
}
function visibleOrActive(el) {
  return isVisible(el) || document.activeElement === el;
}
function candidateLabel(el) {
  const text = readElementText(el).trim();
  if (text)
    return text.slice(0, 80);
  const aria = el.getAttribute("aria-label") || getAccessibleName(el);
  return aria ? aria.slice(0, 80) : undefined;
}
function isPageLikeSurface(el, rect) {
  const area = candidateArea(rect);
  const viewportArea = window.innerWidth * window.innerHeight;
  if (el.hasAttribute("data-page-id"))
    return true;
  if (!isHtmlElement(el))
    return false;
  const inlineStyle = el.getAttribute("style") || "";
  const centered = rect.cx >= window.innerWidth * 0.15 && rect.cx <= window.innerWidth * 0.85;
  if (!centered)
    return false;
  if (area >= viewportArea * 0.12 && (inlineStyle.includes("transform") || inlineStyle.includes("touch-action")))
    return true;
  return false;
}
function maybeClassifyCandidate(el) {
  const rect = boundingBox(el);
  if (rect.w < 2 || rect.h < 2)
    return null;
  if (!visibleOrActive(el))
    return null;
  const tag = el.tagName.toLowerCase();
  const role = getEffectiveRole(el);
  const area = candidateArea(rect);
  const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
  if (el.hasAttribute("data-page-id")) {
    return {
      el,
      type: "page",
      strategy: "page-container",
      text: candidateLabel(el),
      extras: { pageId: el.getAttribute("data-page-id") || undefined }
    };
  }
  if (tag === "canvas" && area >= viewportArea * 0.08) {
    return { el, type: "page", strategy: "graphic-surface", text: candidateLabel(el) };
  }
  if (tag === "svg" && area >= viewportArea * 0.02) {
    return {
      el,
      type: area >= viewportArea * 0.12 ? "page" : "shape",
      strategy: "graphic-surface",
      text: candidateLabel(el)
    };
  }
  if (role === "application" || role === "document" || role === "main") {
    const hiddenProxy = isHiddenProxyInput(el);
    if (hiddenProxy || area >= viewportArea * 0.04 || document.activeElement === el) {
      return {
        el,
        type: role === "main" || role === "document" ? "page" : "group",
        strategy: hiddenProxy ? "focus-proxy" : "semantic-root",
        text: candidateLabel(el),
        extras: { hiddenProxy }
      };
    }
  }
  if (isLikelyWritable(el)) {
    return {
      el,
      type: "text",
      strategy: isHiddenProxyInput(el) ? "focus-proxy" : "writable-surface",
      text: candidateLabel(el),
      extras: {
        writable: true,
        hiddenProxy: isHiddenProxyInput(el),
        focused: document.activeElement === el
      }
    };
  }
  if (isPageLikeSurface(el, rect)) {
    return {
      el,
      type: "page",
      strategy: "structural-surface",
      text: candidateLabel(el)
    };
  }
  return null;
}
function elementSignature(el) {
  const rect = boundingBox(el);
  const pageId = el.getAttribute("data-page-id") || "";
  const role = el.getAttribute("role") || "";
  const aria = (el.getAttribute("aria-label") || getAccessibleName(el) || "").slice(0, 60);
  return [
    el.tagName.toLowerCase(),
    role,
    pageId,
    aria,
    normalizeRect(rect)
  ].join("|");
}
function getOrAssignSceneId(el, type, strategy) {
  const existing = sceneElementToId.get(el);
  if (existing) {
    const ref = sceneRefRegistry.get(existing);
    if (ref?.deref() === el)
      return existing;
  }
  const id = `s${nextSceneId++}`;
  sceneRefRegistry.set(id, new WeakRef(el));
  sceneElementToId.set(el, id);
  sceneRefMeta.set(id, { signature: elementSignature(el), type, strategy });
  return id;
}
function resolveSceneId(id) {
  const ref = sceneRefRegistry.get(id);
  if (ref) {
    const el = ref.deref();
    if (el && el.isConnected)
      return el;
  }
  const meta = sceneRefMeta.get(id);
  if (!meta)
    return null;
  let found = null;
  walkWithShadow(document.body, (el) => {
    if (found || !visibleOrActive(el))
      return;
    if (elementSignature(el) === meta.signature)
      found = el;
  });
  if (found) {
    sceneRefRegistry.set(id, new WeakRef(found));
    sceneElementToId.set(found, id);
  }
  return found;
}
function discoverAdaptiveSceneObjects(opts) {
  const cacheKey = discoveryCacheKey();
  if (cachedDiscovery && cachedDiscovery.key === cacheKey && Date.now() - cachedDiscovery.generatedAt < 1000) {
    return opts?.type ? cachedDiscovery.objects.filter((o) => o.type === opts.type) : cachedDiscovery.objects;
  }
  const out = [];
  const seen = new Set;
  walkWithShadow(document.body, (el) => {
    const candidate = maybeClassifyCandidate(el);
    if (!candidate)
      return;
    if (opts?.type && opts.type !== candidate.type)
      return;
    const rect = boundingBox(candidate.el);
    const key = `${candidate.type}:${candidate.strategy}:${normalizeRect(rect)}`;
    if (seen.has(key))
      return;
    seen.add(key);
    const id = getOrAssignSceneId(candidate.el, candidate.type, candidate.strategy);
    out.push({
      id,
      type: candidate.type,
      rect,
      text: candidate.text,
      extras: {
        ...candidate.extras || {},
        strategy: candidate.strategy,
        profile: opts?.profileName || "generic"
      }
    });
  });
  const sorted = out.sort((a, b) => {
    const areaDiff = candidateArea(b.rect) - candidateArea(a.rect);
    if (areaDiff !== 0)
      return areaDiff;
    return a.id.localeCompare(b.id);
  });
  cachedDiscovery = {
    key: cacheKey,
    generatedAt: Date.now(),
    objects: sorted
  };
  return opts?.type ? sorted.filter((o) => o.type === opts.type) : sorted;
}
function resolveAdaptiveSceneTarget(id) {
  const el = resolveSceneId(id);
  if (!el)
    return null;
  return {
    id,
    element: el,
    rect: boundingBox(el),
    text: candidateLabel(el),
    extras: {
      role: getEffectiveRole(el),
      hiddenProxy: isHiddenProxyInput(el),
      writable: isLikelyWritable(el)
    }
  };
}
function hitTestAdaptiveScene(x, y) {
  const list = discoverAdaptiveSceneObjects({ profileName: "generic" });
  let best = null;
  let bestArea = Infinity;
  for (const item of list) {
    if (x >= item.rect.x && x <= item.rect.x + item.rect.w && y >= item.rect.y && y <= item.rect.y + item.rect.h) {
      const area = candidateArea(item.rect);
      if (area < bestArea) {
        bestArea = area;
        best = item;
      }
    }
  }
  if (best)
    return best;
  const el = document.elementFromPoint(x, y);
  const candidate = el ? maybeClassifyCandidate(el) : null;
  if (!candidate)
    return null;
  const id = getOrAssignSceneId(candidate.el, candidate.type, candidate.strategy);
  return {
    id,
    type: candidate.type,
    rect: boundingBox(candidate.el),
    text: candidate.text,
    extras: {
      ...candidate.extras || {},
      strategy: candidate.strategy
    }
  };
}
function deepestActiveElement(root = document) {
  let active = root.activeElement;
  while (active) {
    const shadow = getShadowRoot(active);
    const nested = shadow?.activeElement;
    if (!nested || nested === active)
      break;
    active = nested;
  }
  return active;
}
function findFocusedWritableSurface() {
  const active = deepestActiveElement();
  if (!active)
    return null;
  const tag = active.tagName;
  const role = active.getAttribute("role");
  if (tag === "TEXTAREA") {
    return { element: active, kind: "textarea", text: active.value || "" };
  }
  if (tag === "INPUT") {
    const hiddenProxy = isHiddenProxyInput(active);
    return {
      element: active,
      kind: hiddenProxy ? role === "application" ? "application-proxy" : "hidden-input" : "input",
      text: active.value || ""
    };
  }
  if (active.isContentEditable || active.getAttribute("contenteditable") === "true") {
    return { element: active, kind: "contenteditable", text: active.textContent || "" };
  }
  if (role === "textbox" || role === "combobox" || role === "searchbox") {
    return { element: active, kind: "textbox", text: active.textContent || "" };
  }
  return null;
}
function readFocusedWritableText() {
  const surface = findFocusedWritableSurface();
  if (!surface)
    return null;
  const text = maskSensitiveText(surface.element, surface.text);
  return { text, length: text.length };
}
function setInputValue(el, text) {
  const tag = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(tag, "value")?.set;
  if (setter)
    setter.call(el, text);
  else
    el.value = text;
  el.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text }));
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return el.value === text;
}
function writeToFocusedWritableSurface(text, clear = false) {
  const surface = findFocusedWritableSurface();
  if (!surface)
    return { success: false, error: "no focused writable editor surface" };
  const current = surface.text;
  const next = clear ? text : current + text;
  try {
    surface.element.focus();
  } catch {}
  if (surface.kind === "input" || surface.kind === "textarea" || surface.kind === "hidden-input" || surface.kind === "application-proxy") {
    const field = surface.element;
    const ok = setInputValue(field, next);
    if (ok || field.value !== current)
      markDocumentEdited();
    return {
      success: ok,
      error: ok ? undefined : "focused input surface did not accept the value update",
      method: "dom",
      verified: ok
    };
  }
  if (surface.kind === "contenteditable") {
    try {
      if (clear) {
        document.execCommand("selectAll", false);
        document.execCommand("delete", false);
      }
      document.execCommand("insertText", false, text);
      surface.element.dispatchEvent(new Event("input", { bubbles: true }));
      const updated = surface.element.textContent || "";
      const verified = clear ? updated === text : updated.includes(text);
      if (verified || updated !== current)
        markDocumentEdited();
      return {
        success: verified,
        error: verified ? undefined : "contenteditable surface did not reflect inserted text",
        method: "dom",
        verified
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  if (surface.kind === "textbox") {
    surface.element.textContent = next;
    surface.element.dispatchEvent(new Event("input", { bubbles: true }));
    const updated = surface.element.textContent || "";
    const verified = updated === next;
    if (verified || updated !== current)
      markDocumentEdited();
    return {
      success: verified,
      error: verified ? undefined : "textbox surface did not reflect inserted text",
      method: "dom",
      verified
    };
  }
  return { success: false, error: "focused writable surface is unsupported" };
}
function selectedAdaptiveScene() {
  const writable = findFocusedWritableSurface();
  if (writable) {
    const id = getOrAssignSceneId(writable.element, "text", "focused-writable");
    const label = getAccessibleName(writable.element) || writable.element.getAttribute("aria-label") || writable.kind;
    return {
      has: true,
      id,
      label,
      text: maskSensitiveText(writable.element, writable.text).slice(0, 200),
      extras: {
        kind: writable.kind,
        writable: true,
        focused: true
      }
    };
  }
  const active = deepestActiveElement();
  if (active) {
    const id = getOrAssignSceneId(active, "group", "focused-element");
    return {
      has: true,
      id,
      label: getAccessibleName(active) || active.getAttribute("aria-label") || active.tagName.toLowerCase(),
      text: readElementText(active).slice(0, 200),
      extras: {
        role: getEffectiveRole(active),
        focused: true
      }
    };
  }
  const app = document.querySelector('[role="application"]');
  const label = app?.getAttribute("aria-label") || undefined;
  return { has: !!label, label };
}
function cursorToAdaptiveScene(x, y) {
  try {
    clickAtViewport(x, y);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
function describeAdaptiveProfile(name = "generic", notes) {
  const objects = discoverAdaptiveSceneObjects({ profileName: name });
  const strategies = Array.from(new Set(objects.map((o) => String(o.extras?.strategy || "unknown")).concat(findFocusedWritableSurface() ? ["focused-writable"] : [])));
  const writable = findFocusedWritableSurface();
  const capabilities = ["list", "resolve", "selected", "hitTest", "cursorTo", "trustedInput"];
  if (objects.length > 0)
    capabilities.push("geometry");
  if (writable)
    capabilities.push("text", "writeAtCursor");
  return {
    name,
    capabilities,
    strategies: strategies.length > 0 ? strategies : ["fallback"],
    geometryAddressable: objects.length > 0,
    focusAddressable: !!document.activeElement,
    textWritable: !!writable,
    modelProbe: false,
    trustedInput: true,
    notes
  };
}

// extension/src/content/scene/profiles/generic.ts
var observerObjectCache = new Map;
function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value))
    return value;
  return null;
}
function toRect(entry) {
  const base = entry.rect || entry.bbox;
  const x = asNumber(base?.x ?? entry.x);
  const y = asNumber(base?.y ?? entry.y);
  const w = asNumber(base?.w);
  const h = asNumber(base?.h);
  if (x === null || y === null)
    return null;
  const width = w ?? 1;
  const height = h ?? 1;
  return {
    x,
    y,
    w: width,
    h: height,
    cx: x + width / 2,
    cy: y + height / 2
  };
}
function observerKindToSceneType(kind) {
  if (kind === "text")
    return "text";
  if (kind === "image")
    return "image";
  if (kind === "rect" || kind === "path")
    return "shape";
  return "unknown";
}
function observerSceneObjects(profileName) {
  observerObjectCache.clear();
  const data = getCanvasBridgeObjects({ limit: 200 });
  if (!data.installed)
    return [];
  return data.objects.map((entry, idx) => {
    const rect = toRect(entry);
    if (!rect)
      return null;
    const kind = String(entry.kind || "").trim();
    const id = `cvobj-${String(entry.canvasId || "unknown")}-${idx}`;
    const obj = {
      id,
      type: observerKindToSceneType(kind),
      rect,
      text: typeof entry.text === "string" ? entry.text : undefined,
      extras: {
        strategy: "canvas-observer",
        profile: profileName,
        canvasId: entry.canvasId,
        observerKind: kind,
        source: entry.source,
        confidence: entry.confidence
      }
    };
    observerObjectCache.set(id, obj);
    return obj;
  }).filter((entry) => !!entry);
}
var genericProfile = {
  name: "generic",
  detect() {
    return true;
  },
  list(opts) {
    const base = discoverAdaptiveSceneObjects({ type: opts?.type, profileName: "generic" });
    const observer = observerSceneObjects("generic");
    if (opts?.type) {
      return [...base, ...observer.filter((entry) => entry.type === opts.type)];
    }
    return [...base, ...observer];
  },
  resolve(id) {
    if (id.startsWith("cvobj-")) {
      const cached = observerObjectCache.get(id);
      if (cached)
        return cached;
    }
    return resolveAdaptiveSceneTarget(id);
  },
  selected() {
    return selectedAdaptiveScene();
  },
  text() {
    return readFocusedWritableText();
  },
  writeAtCursor(text) {
    return writeToFocusedWritableSurface(text);
  },
  cursorTo(opts) {
    return cursorToAdaptiveScene(opts.x, opts.y);
  },
  hitTest(x, y) {
    const observer = observerSceneObjects("generic");
    const hit = observer.find((o) => x >= o.rect.x && x <= o.rect.x + o.rect.w && y >= o.rect.y && y <= o.rect.y + o.rect.h);
    if (hit)
      return hit;
    return hitTestAdaptiveScene(x, y);
  },
  describe() {
    return describeAdaptiveProfile("generic", [
      "Capability-driven fallback profile",
      "Uses semantics, geometry, focus, and writable-surface detection",
      "Consumes canvas-observer objects when available"
    ]);
  }
};

// extension/src/content/scene/profiles/canva.ts
var canvaProfile = {
  name: "canva",
  autoDetect: false,
  detect() {
    return false;
  },
  list(opts) {
    return discoverAdaptiveSceneObjects({ type: opts?.type, profileName: "canva" });
  },
  resolve(id) {
    return resolveAdaptiveSceneTarget(id);
  },
  selected() {
    return selectedAdaptiveScene();
  },
  zoom() {
    const all = Array.from(document.querySelectorAll('[style*="scale"]'));
    for (const el of all) {
      const m = (el.style.transform || "").match(/scale\(([\d.]+)\)/);
      if (m) {
        const s = parseFloat(m[1]);
        if (s > 0 && s < 10)
          return s;
      }
    }
    return 1;
  },
  text() {
    return readFocusedWritableText();
  },
  writeAtCursor(text) {
    return writeToFocusedWritableSurface(text);
  },
  cursorTo(opts) {
    return cursorToAdaptiveScene(opts.x, opts.y);
  },
  hitTest(x, y) {
    return hitTestAdaptiveScene(x, y);
  },
  describe() {
    return describeAdaptiveProfile("canva", [
      "Optional adapter alias",
      "Delegates to capability-driven discovery instead of vendor-specific ids"
    ]);
  }
};

// extension/src/content/scene/profiles/google-docs.ts
init_ops();
init_sensitive();
function findTextEventTarget() {
  const iframe = document.querySelector(".docs-texteventtarget-iframe");
  if (!iframe)
    return null;
  try {
    const doc = iframe.contentDocument;
    if (!doc)
      return null;
    const textbox = doc.querySelector('[role="textbox"]') || doc.querySelector("[contenteditable]");
    if (!textbox)
      return null;
    return { iframe, doc, textbox };
  } catch {
    return null;
  }
}
function kixPages() {
  return Array.from(document.querySelectorAll(".kix-page-paginated"));
}
function kixEmbeds() {
  return Array.from(document.querySelectorAll(".kix-embeddedobjectdragger, .kix-embeddedobjectdragger-embeddedentity"));
}
var googleDocsProfile = {
  name: "google-docs",
  detect() {
    try {
      return location.host === "docs.google.com" && location.pathname.startsWith("/document/");
    } catch {
      return false;
    }
  },
  list(opts) {
    const out = [];
    if (!opts?.type || opts.type === "page") {
      const pages = kixPages();
      pages.forEach((p, i) => {
        const rect = p.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2)
          return;
        out.push({
          id: `page-${i}`,
          type: "page",
          rect: boundingBox(p),
          extras: { pageIndex: i }
        });
      });
    }
    if (!opts?.type || opts.type === "embed") {
      const embeds = kixEmbeds();
      embeds.forEach((e, i) => {
        const rect = e.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2)
          return;
        const aria = e.getAttribute("aria-label") || undefined;
        out.push({
          id: `embed-${i}`,
          type: "embed",
          rect: boundingBox(e),
          text: aria,
          extras: { embedIndex: i }
        });
      });
    }
    return out;
  },
  resolve(id) {
    const pageMatch = id.match(/^page-(\d+)$/);
    if (pageMatch) {
      const idx = parseInt(pageMatch[1]);
      const el = kixPages()[idx];
      return el ? { id, element: el, rect: boundingBox(el), extras: { pageIndex: idx } } : null;
    }
    const embedMatch = id.match(/^embed-(\d+)$/);
    if (embedMatch) {
      const idx = parseInt(embedMatch[1]);
      const el = kixEmbeds()[idx];
      return el ? { id, element: el, rect: boundingBox(el), extras: { embedIndex: idx } } : null;
    }
    return null;
  },
  selected() {
    const tet = findTextEventTarget();
    if (!tet)
      return { has: false };
    try {
      const sel = tet.iframe.contentWindow?.getSelection();
      if (!sel || sel.rangeCount === 0)
        return { has: false };
      const range = sel.getRangeAt(0);
      const text = isSensitive(tet.textbox) && range.toString() ? SECURE_MASK : range.toString();
      return {
        has: text.length > 0,
        text: text.slice(0, 200),
        label: text ? `selection(${text.length} chars)` : "caret"
      };
    } catch {
      return { has: false };
    }
  },
  text(opts) {
    const tet = findTextEventTarget();
    if (!tet)
      return null;
    const text = safeText(tet.textbox);
    return {
      text,
      html: opts?.withHtml ? safeHtml(tet.textbox) : undefined,
      length: text.length
    };
  },
  writeAtCursor(text) {
    const tet = findTextEventTarget();
    if (!tet)
      return { success: false, error: "text event target iframe not found" };
    try {
      try {
        tet.iframe.focus();
      } catch {}
      try {
        tet.textbox.focus();
      } catch {}
      const iframeDoc = tet.doc;
      let ok = false;
      try {
        ok = !!iframeDoc.execCommand && iframeDoc.execCommand("insertText", false, text);
      } catch {}
      if (!ok) {
        try {
          const ev = new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "insertText", data: text });
          tet.textbox.dispatchEvent(ev);
          const ev2 = new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: text });
          tet.textbox.dispatchEvent(ev2);
          ok = true;
        } catch {}
      }
      if (!ok)
        return { success: false, error: "both execCommand and InputEvent dispatch failed" };
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
  cursorTo(opts) {
    try {
      clickAtViewport(opts.x, opts.y);
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
  async render(id) {
    const pageMatch = id.match(/^page-(\d+)$/);
    if (!pageMatch)
      return null;
    const idx = parseInt(pageMatch[1]);
    const page = kixPages()[idx];
    if (!page)
      return null;
    const canvas = page.querySelector(".kix-canvas-tile-content");
    if (!canvas)
      return null;
    try {
      const dataUrl = canvas.toDataURL("image/png");
      return {
        id,
        width: canvas.width,
        height: canvas.height,
        dataUrl,
        format: "png"
      };
    } catch (err) {
      throw new Error(`render failed: ${err.message}`);
    }
  },
  describe() {
    return {
      name: "google-docs",
      capabilities: ["list", "resolve", "selected", "text", "writeAtCursor", "cursorTo", "render", "trustedInput"],
      strategies: ["profile:google-docs", "hidden-iframe-textbox", "canvas-page-render"],
      geometryAddressable: true,
      focusAddressable: true,
      textWritable: true,
      modelProbe: false,
      trustedInput: true,
      notes: ["Uses the hidden text-event-target iframe for text read/write"]
    };
  }
};

// extension/src/content/scene/profiles/google-slides.ts
init_ops();
init_sensitive();
var FILMSTRIP_ID = /^filmstrip-slide-(\d+)-(.+)$/;
function gatherSlides() {
  const byIndex = new Map;
  for (const wrapper of Array.from(document.querySelectorAll("g.punch-filmstrip-thumbnail"))) {
    const pageId = wrapper.getAttribute("data-slide-page-id");
    const g = Array.from(wrapper.querySelectorAll('g[id^="filmstrip-slide-"]')).find((el) => FILMSTRIP_ID.exec(el.id)?.[2] === pageId);
    if (!pageId || !g)
      continue;
    const index = parseInt(FILMSTRIP_ID.exec(g.id)[1], 10);
    if (byIndex.has(index))
      continue;
    const rect = boundingBox(g);
    const img = g.querySelector("image");
    const blob = img ? img.getAttribute("xlink:href") || img.getAttribute("href") || undefined : undefined;
    byIndex.set(index, { index, id: g.id, rect, blobUrl: blob, pageId });
  }
  const out = Array.from(byIndex.values()).sort((a, b) => a.index - b.index);
  const current = currentSlideId();
  if (current) {
    for (const s of out) {
      const sWithPage = s;
      if (sWithPage.pageId === current)
        s.current = true;
    }
  }
  return out;
}
function currentSlideId() {
  try {
    const h = window.location.hash;
    const m = h.match(/slide=id\.([\w:-]+)/);
    if (m) {
      const pageId = m[1];
      if (pageId === "p" && !document.querySelector('g.punch-filmstrip-thumbnail[data-slide-page-id="p"]')) {
        const firstThumb = document.querySelector("g.punch-filmstrip-thumbnail");
        return firstThumb?.getAttribute("data-slide-page-id") || null;
      }
      return pageId;
    }
  } catch {}
  const main = document.querySelector("#editor-p");
  if (!main)
    return null;
  for (const child of Array.from(main.children)) {
    const id = child.id || "";
    if (id.startsWith("editor-gd"))
      return id.replace(/^editor-/, "");
  }
  return null;
}
var googleSlidesProfile = {
  name: "google-slides",
  detect() {
    try {
      return location.host === "docs.google.com" && location.pathname.startsWith("/presentation/");
    } catch {
      return false;
    }
  },
  list() {
    const slides = gatherSlides();
    return slides.map((s) => ({
      id: s.id,
      type: "slide",
      rect: s.rect,
      text: s.blobUrl ? `[blob: ${s.blobUrl.slice(0, 40)}]` : undefined,
      extras: { slideIndex: s.index, current: !!s.current, blobUrl: s.blobUrl }
    }));
  },
  resolve(id) {
    const el = document.getElementById(id);
    return el ? { id, element: el, rect: boundingBox(el) } : null;
  },
  selected() {
    const app = document.querySelector("[role=application]");
    const label = app?.getAttribute("aria-label") || undefined;
    const current = currentSlideId();
    return { has: !!label || !!current, label, id: current || undefined };
  },
  slides() {
    return gatherSlides();
  },
  slideCurrent() {
    const slides = gatherSlides();
    return slides.find((s) => s.current) || slides[0] || null;
  },
  slideGoto(index) {
    const slides = gatherSlides();
    const target = slides.find((s) => s.index === index);
    if (!target)
      return { success: false, error: `slide index ${index} out of range: the page has ${slides.length ? `slides ${slides.map((s) => s.index).join(", ")}` : "no slides"} loaded` };
    const filmstripGroup = document.getElementById(target.id);
    if (!filmstripGroup)
      return { success: false, error: `slide ${target.id} not in DOM` };
    const thumbWrapper = filmstripGroup.closest("g.punch-filmstrip-thumbnail");
    if (!thumbWrapper)
      return { success: false, error: "no punch-filmstrip-thumbnail ancestor" };
    const pageId = thumbWrapper.getAttribute("data-slide-page-id");
    if (!pageId)
      return { success: false, error: "no data-slide-page-id on thumbnail" };
    const newHash = `#slide=id.${pageId}`;
    try {
      window.location.hash = newHash;
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  },
  notes(slideIndex) {
    const paragraphs = Array.from(document.querySelectorAll('[id^="speakernotes-"][id*="-paragraph-"]'));
    if (paragraphs.length === 0) {
      const notesContainer = document.getElementById("speakernotes") || document.getElementById("speakernotes-workspace");
      if (notesContainer)
        return safeText(notesContainer).trim() || null;
      return null;
    }
    const text = paragraphs.map((p) => safeText(p).trim()).filter(Boolean).join(`
`);
    return text || null;
  },
  text() {
    const iframe = document.querySelector(".docs-texteventtarget-iframe");
    if (!iframe)
      return null;
    try {
      const doc = iframe.contentDocument;
      if (!doc)
        return null;
      const textbox = doc.querySelector("[role=textbox]") || doc.querySelector("[contenteditable]");
      if (!textbox)
        return null;
      const text = safeText(textbox).trim();
      return { text, length: text.length };
    } catch {
      return null;
    }
  },
  async render(id) {
    const slide = document.getElementById(id);
    if (!slide)
      return null;
    const img = slide.querySelector("image");
    if (!img)
      return null;
    const href = img.getAttribute("xlink:href") || img.getAttribute("href");
    if (!href)
      return null;
    try {
      const resp = await fetch(href);
      const blob = await resp.blob();
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      if (!ctx)
        return null;
      ctx.drawImage(bitmap, 0, 0);
      const dataUrl = canvas.toDataURL("image/png");
      return { id, width: bitmap.width, height: bitmap.height, dataUrl, format: "png" };
    } catch {
      return null;
    }
  },
  describe() {
    return {
      name: "google-slides",
      capabilities: ["list", "resolve", "selected", "slides", "slideCurrent", "slideGoto", "notes", "render", "text", "trustedInput"],
      strategies: ["profile:google-slides", "filmstrip-svg", "hash-navigation", "notes-dom"],
      geometryAddressable: true,
      focusAddressable: true,
      textWritable: false,
      modelProbe: false,
      trustedInput: true,
      notes: ["Slide navigation uses the URL hash/page-id model rather than synthetic thumbnail clicks"]
    };
  }
};

// extension/src/content/scene/engine.ts
init_input_simulation();
var profiles = [];
var genericRegistered = false;
var builtinsRegistered = false;
function ensureBuiltins() {
  if (builtinsRegistered)
    return;
  builtinsRegistered = true;
  profiles.push(canvaProfile);
  profiles.push(googleSlidesProfile);
  profiles.push(googleDocsProfile);
}
function ensureGeneric() {
  if (genericRegistered)
    return;
  genericRegistered = true;
  profiles.push(genericProfile);
}
function detectProfile(override) {
  ensureBuiltins();
  ensureGeneric();
  if (override) {
    const match = profiles.find((p) => p.name === override);
    if (match)
      return match;
  }
  for (const p of profiles) {
    try {
      if (p === genericProfile)
        continue;
      if (p.autoDetect === false)
        continue;
      if (p.detect())
        return p;
    } catch {}
  }
  return genericProfile;
}
function wrap(profile, fn) {
  try {
    const data = fn();
    if (data === null || data === undefined) {
      return { success: false, error: "no data", profile: profile.name };
    }
    return { success: true, data, profile: profile.name };
  } catch (err) {
    return { success: false, error: err.message, profile: profile.name };
  }
}
async function wrapAsync(profile, fn) {
  try {
    const data = await fn();
    if (data === null || data === undefined) {
      return { success: false, error: "no data", profile: profile.name };
    }
    return { success: true, data, profile: profile.name };
  } catch (err) {
    return { success: false, error: err.message, profile: profile.name };
  }
}
function inferDescription(p) {
  const caps = [];
  if (p.list)
    caps.push("list");
  if (p.resolve)
    caps.push("resolve");
  if (p.selected)
    caps.push("selected");
  if (p.zoom)
    caps.push("zoom");
  if (p.text)
    caps.push("text");
  if (p.writeAtCursor)
    caps.push("writeAtCursor");
  if (p.cursorTo)
    caps.push("cursorTo");
  if (p.render)
    caps.push("render");
  if (p.slides)
    caps.push("slides");
  if (p.slideCurrent)
    caps.push("slideCurrent");
  if (p.slideGoto)
    caps.push("slideGoto");
  if (p.notes)
    caps.push("notes");
  if (p.hitTest)
    caps.push("hitTest");
  caps.push("trustedInput");
  return {
    name: p.name,
    capabilities: caps,
    strategies: [`profile:${p.name}`],
    geometryAddressable: !!(p.list || p.resolve || p.hitTest),
    focusAddressable: !!p.selected,
    textWritable: !!p.writeAtCursor,
    modelProbe: false,
    trustedInput: true
  };
}
function canvasProfileName(override) {
  const p = detectProfile(override);
  const data = p.describe ? p.describe() : inferDescription(p);
  return { success: true, data, profile: p.name };
}
function canvasList(opts) {
  const p = detectProfile(opts?.profile);
  if (!p.list)
    return { success: false, error: `profile '${p.name}' does not support list()`, profile: p.name };
  return wrap(p, () => p.list({ type: opts?.type }));
}
function canvasResolve(id, profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.resolve)
    return { success: false, error: `profile '${p.name}' does not support resolve()`, profile: p.name };
  const resolved = p.resolve(id);
  if (!resolved)
    return { success: false, error: `no element matches id '${id}'`, profile: p.name };
  return { success: true, data: resolved, profile: p.name };
}
function canvasSelected(profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.selected)
    return { success: false, error: `profile '${p.name}' does not support selected()`, profile: p.name };
  return wrap(p, () => p.selected());
}
function canvasZoom(profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.zoom)
    return { success: false, error: `profile '${p.name}' does not support zoom()`, profile: p.name };
  return wrap(p, () => p.zoom());
}
function canvasText(opts) {
  const p = detectProfile(opts?.profile);
  if (!p.text)
    return { success: false, error: `profile '${p.name}' does not support text()`, profile: p.name };
  return wrap(p, () => p.text({ withHtml: opts?.withHtml }));
}
function canvasInsertText(text, profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.writeAtCursor)
    return { success: false, error: `profile '${p.name}' does not support writeAtCursor()`, profile: p.name };
  const r = p.writeAtCursor(text);
  if (!r.success)
    return { success: false, error: r.error || "writeAtCursor failed", profile: p.name };
  return {
    success: true,
    data: {
      inserted: text.length,
      method: r.method || "dom",
      verified: r.verified !== false,
      text: r.text
    },
    profile: p.name
  };
}
function canvasCursorTo(x, y, profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.cursorTo)
    return { success: false, error: `profile '${p.name}' does not support cursorTo()`, profile: p.name };
  const r = p.cursorTo({ x, y });
  if (!r.success)
    return { success: false, error: r.error || "cursorTo failed", profile: p.name };
  return { success: true, data: { x, y }, profile: p.name };
}
async function canvasRender(id, profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.render)
    return { success: false, error: `profile '${p.name}' does not support render()`, profile: p.name };
  return wrapAsync(p, () => p.render(id));
}
function canvasSlideList(profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.slides)
    return { success: false, error: `profile '${p.name}' does not support slides()`, profile: p.name };
  return wrap(p, () => p.slides());
}
function canvasSlideCurrent(profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.slideCurrent)
    return { success: false, error: `profile '${p.name}' does not support slideCurrent()`, profile: p.name };
  return wrap(p, () => p.slideCurrent());
}
function openSlide(p) {
  const s = p.slideCurrent?.();
  return s?.current === true ? s.index : undefined;
}
function canvasSlideGoto(target, profileOverride, relative) {
  const p = detectProfile(profileOverride);
  if (!p.slideGoto)
    return { success: false, error: `profile '${p.name}' does not support slideGoto()`, profile: p.name };
  const open = relative ? openSlide(p) : undefined;
  if (relative && open === undefined)
    return { success: false, error: "cannot tell which slide is open, so nothing was moved; run 'interceptor scene slide goto <n>'", profile: p.name };
  const index = open === undefined ? target : open + (relative === "prev" ? -1 : 1);
  const r = p.slideGoto(index);
  if (!r.success)
    return { success: false, error: r.error || "slideGoto failed", profile: p.name };
  return { success: true, data: { index }, profile: p.name };
}
function canvasNotes(slideIndex, profileOverride) {
  const p = detectProfile(profileOverride);
  if (!p.notes)
    return { success: false, error: `profile '${p.name}' does not support notes()`, profile: p.name };
  const open = slideIndex === undefined ? undefined : openSlide(p);
  if (slideIndex !== undefined && open !== slideIndex) {
    return { success: false, error: `${open === undefined ? "cannot tell which slide is open" : `slide ${open} is open, not slide ${slideIndex}`}, and only the open slide's notes can be read; run 'interceptor scene slide goto ${slideIndex}' first`, profile: p.name };
  }
  return wrap(p, () => p.notes(slideIndex));
}
function canvasHit(x, y, profileOverride) {
  const p = detectProfile(profileOverride);
  if (p.hitTest)
    return wrap(p, () => p.hitTest(x, y));
  if (p.list) {
    const list = p.list({}) || [];
    const best = list.find((o) => x >= o.rect.x && x <= o.rect.x + o.rect.w && y >= o.rect.y && y <= o.rect.y + o.rect.h);
    if (!best)
      return { success: false, error: "no scene object at coordinates", profile: p.name };
    return { success: true, data: best, profile: p.name };
  }
  return { success: false, error: `profile '${p.name}' cannot hit-test`, profile: p.name };
}
function selectionChanged(before, after) {
  try {
    return JSON.stringify(before) !== JSON.stringify(after);
  } catch {
    return before !== after;
  }
}
async function handleCanvasAction(action) {
  const profileOverride = action.profile;
  try {
    switch (action.type) {
      case "scene_profile": {
        const verbose = !!action.verbose;
        const r = canvasProfileName(profileOverride);
        if (verbose)
          return r;
        if (r.success && r.data)
          return { success: true, data: r.data.name };
        return r;
      }
      case "scene_list": {
        const r = canvasList({ type: action.filter, profile: profileOverride });
        return r;
      }
      case "scene_click":
      case "scene_dblclick":
      case "scene_select": {
        const id = action.id;
        if (!id)
          return { success: false, error: "missing id" };
        const resolved = canvasResolve(id, profileOverride);
        if (!resolved.success)
          return resolved;
        await Promise.resolve().then(() => init_ops());
        const target = resolved.data;
        const beforeSelection = canvasSelected(profileOverride);
        const cx = Math.round(target.rect.cx);
        const cy = Math.round(target.rect.cy);
        if (action.type === "scene_click" && action.os) {
          return {
            success: true,
            data: {
              id,
              clicked: false,
              at: { x: cx, y: cy },
              method: "os_click"
            }
          };
        }
        if (action.type === "scene_dblclick") {
          if (target.element)
            dblclickElementCenter(target.element);
          else {
            const clicked = document.elementFromPoint(cx, cy);
            if (clicked)
              dblclickElementCenter(clicked);
          }
          return {
            success: true,
            data: { id, clicked: true, at: { x: cx, y: cy }, method: "synthetic" }
          };
        }
        const click = target.element ? () => clickElementCenter(target.element) : await Promise.resolve().then(() => (init_ops(), {})).then(({}) => () => clickAtViewport(cx, cy));
        const mutation = waitForMutation(200);
        click();
        const mutated = await mutation;
        const afterSelection = canvasSelected(profileOverride);
        const changed = mutated || selectionChanged(beforeSelection.data, afterSelection.data);
        return {
          success: true,
          data: { id, clicked: true, at: { x: cx, y: cy }, method: "synthetic" },
          warning: changed || action.escalate === false ? undefined : "no DOM change after scene click — try: interceptor scene click --trusted " + id
        };
      }
      case "scene_selected":
        return canvasSelected(profileOverride);
      case "scene_zoom":
        return canvasZoom(profileOverride);
      case "scene_text":
        return canvasText({ withHtml: !!action.withHtml, profile: profileOverride });
      case "scene_insert":
        return canvasInsertText(action.text, profileOverride);
      case "scene_cursor_to":
        return canvasCursorTo(action.x, action.y, profileOverride);
      case "scene_cursor":
        return canvasSelected(profileOverride);
      case "scene_slide_list":
        return canvasSlideList(profileOverride);
      case "scene_slide_current":
        return canvasSlideCurrent(profileOverride);
      case "scene_slide_goto":
        return canvasSlideGoto(action.index, profileOverride, action.relative);
      case "scene_notes":
        return canvasNotes(action.slideIndex, profileOverride);
      case "scene_render": {
        const r = await canvasRender(action.id, profileOverride);
        return r;
      }
      case "scene_hit":
        return canvasHit(action.x, action.y, profileOverride);
      default:
        return { success: false, error: `unknown scene action: ${action.type}` };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// extension/src/content/dom-screenshot.ts
init_input_simulation();
init_deep_query();
init_sensitive();
var TRANSPARENT_1PX = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABh6FO1AAAAABJRU5ErkJggg==";
var SKIP_TAGS2 = new Set(["script", "noscript", "style", "link", "meta", "template", "iframe", "object", "embed"]);
function extractUrls(cssValue) {
  const out = [];
  const re = /url\((['"]?)([^'")]+)\1\)/g;
  let m;
  while ((m = re.exec(cssValue)) !== null) {
    const u = (m[2] || "").trim();
    if (u && u.indexOf("data:") !== 0)
      out.push(u);
  }
  return out;
}
async function fetchResourceAsDataUrl(url) {
  try {
    const res = await fetch(url, { mode: "cors", cache: "force-cache" });
    if (!res.ok)
      return TRANSPARENT_1PX;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader;
      reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : TRANSPARENT_1PX);
      reader.onerror = () => resolve(TRANSPARENT_1PX);
      reader.readAsDataURL(blob);
    });
  } catch {
    return TRANSPARENT_1PX;
  }
}
function loadSvgImage(svgDataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image;
    img.onload = () => {
      img.decode().then(() => resolve(img)).catch(() => resolve(img));
    };
    img.onerror = () => reject(new Error("foreignObject SVG failed to rasterize"));
    img.src = svgDataUrl;
  });
}
function inlineComputedStyle(srcEl, cloneEl, collect) {
  const cs = window.getComputedStyle(srcEl);
  let cssText = "";
  for (let i = 0;i < cs.length; i++) {
    const name = cs[i];
    let value = cs.getPropertyValue(name);
    if (name === "font-size" && value.endsWith("px")) {
      const n = parseFloat(value);
      if (n > 0)
        value = `${n - 0.1}px`;
    }
    cssText += `${name}:${value};`;
  }
  try {
    cloneEl.style.cssText = cssText;
  } catch {}
  const bg = cs.getPropertyValue("background-image");
  if (bg && bg.indexOf("url(") !== -1) {
    collect.bgJobs.push({ el: cloneEl, value: bg });
    for (const u of extractUrls(bg))
      collect.urls.add(u);
  }
}
var DOTS = "•".repeat(8);
function showFieldState(tag, el, clone) {
  if (tag === "option") {
    clone.toggleAttribute("selected", el.selected);
    return;
  }
  if (tag !== "input" && tag !== "textarea")
    return;
  const { type, value, checked } = el;
  if (type === "checkbox" || type === "radio") {
    clone.toggleAttribute("checked", checked);
    return;
  }
  if (type === "file")
    return;
  const shown = isSensitive(el) ? value && DOTS : value;
  if (tag === "textarea")
    clone.textContent = shown;
  else if (shown || clone.hasAttribute("value"))
    clone.setAttribute("value", shown);
}
function buildStyledClone(src, collect) {
  if (src.nodeType === Node.TEXT_NODE)
    return src.cloneNode(false);
  if (src.nodeType !== Node.ELEMENT_NODE)
    return null;
  const el = src;
  const tag = (el.tagName || "").toLowerCase();
  if (SKIP_TAGS2.has(tag))
    return null;
  if (tag === "canvas") {
    try {
      const dataUrl = el.toDataURL();
      const img = document.createElement("img");
      img.setAttribute("src", dataUrl);
      inlineComputedStyle(el, img, collect);
      return img;
    } catch {}
  }
  if (tag === "svg") {
    const c = el.cloneNode(true);
    try {
      inlineComputedStyle(el, c, collect);
    } catch {}
    return c;
  }
  const c = el.cloneNode(false);
  if (c.style)
    inlineComputedStyle(el, c, collect);
  if (tag === "img") {
    const im = el;
    const url = im.currentSrc || im.src;
    if (url && url.indexOf("data:") !== 0) {
      c.removeAttribute("srcset");
      collect.imgJobs.push({ el: c, url });
      collect.urls.add(url);
    }
  }
  showFieldState(tag, el, c);
  if (tag === "textarea")
    return c;
  const kids = el.childNodes;
  for (let i = 0;i < kids.length; i++) {
    const cc = buildStyledClone(kids[i], collect);
    if (cc)
      c.appendChild(cc);
  }
  return c;
}
function pageBackdrop() {
  const scheme = getComputedStyle(document.documentElement).colorScheme || "";
  const dark = scheme.includes("dark") && (!scheme.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? "#121212" : "#ffffff";
}
async function nativeRenderToDataUrl(node, o) {
  const collect = { imgJobs: [], bgJobs: [], urls: new Set };
  const clone = buildStyledClone(node, collect);
  if (!clone)
    throw new Error("nothing to render");
  const urlList = Array.from(collect.urls);
  const dataUrlMap = new Map;
  await Promise.all(urlList.map(async (u) => {
    dataUrlMap.set(u, await fetchResourceAsDataUrl(u));
  }));
  for (const job of collect.imgJobs) {
    job.el.setAttribute("src", dataUrlMap.get(job.url) || TRANSPARENT_1PX);
  }
  for (const job of collect.bgJobs) {
    let v = job.value;
    for (const u of extractUrls(job.value)) {
      const d = dataUrlMap.get(u);
      if (d)
        v = v.split(u).join(d);
    }
    try {
      job.el.style.backgroundImage = v;
    } catch {}
  }
  if (o.isFull) {
    clone.style.width = `${o.width}px`;
    clone.style.height = `${o.height}px`;
  } else {
    clone.style.margin = "0";
  }
  clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
  const xml = new XMLSerializer().serializeToString(clone);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${o.width}" height="${o.height}">` + `<foreignObject x="0" y="0" width="100%" height="100%">${xml}</foreignObject></svg>`;
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await loadSvgImage(svgUrl);
  const canvas = document.createElement("canvas");
  const fullW = Math.max(1, Math.round(o.width * o.pixelRatio));
  const fullH = Math.max(1, Math.round(o.height * o.pixelRatio));
  canvas.width = o.crop ? Math.max(1, Math.round(o.crop.width * o.pixelRatio)) : fullW;
  canvas.height = o.crop ? Math.max(1, Math.round(o.crop.height * o.pixelRatio)) : fullH;
  const ctx = canvas.getContext("2d");
  if (!ctx)
    throw new Error("2d canvas context unavailable");
  if (o.format === "jpeg") {
    ctx.fillStyle = pageBackdrop();
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  if (o.crop) {
    ctx.drawImage(img, -Math.round(o.crop.x * o.pixelRatio), -Math.round(o.crop.y * o.pixelRatio), fullW, fullH);
  } else {
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  }
  const out = o.format === "jpeg" ? canvas.toDataURL("image/jpeg", o.quality) : canvas.toDataURL("image/png");
  return checkRasterizeOutput(out, canvas.width, canvas.height);
}
function checkRasterizeOutput(dataUrl, width, height) {
  const payloadStart = dataUrl.indexOf(",") + 1;
  if (payloadStart > 0 && dataUrl.length - payloadStart >= 24)
    return dataUrl;
  throw new Error(`rendered canvas ${width}x${height}px exceeds the browser's canvas size limit and produced no image data — ` + `capture a smaller area with --region, or reduce output size with --target-max-long-edge or a smaller --scale`);
}
function resolveTarget(action) {
  const mode = action.mode || "full";
  switch (mode) {
    case "full":
    case "region":
      return { node: document.documentElement };
    case "element": {
      if (action.ref === undefined && action.index === undefined) {
        return { node: null, error: "element mode requires ref or index" };
      }
      const el = resolveElement(action.index, action.ref);
      if (!el) {
        const label = String(action.ref ?? action.index ?? "unknown");
        return { node: null, error: `stale element [${label}] — run interceptor state to refresh` };
      }
      if (!(el instanceof HTMLElement)) {
        return { node: null, error: `target is not an HTMLElement (got ${el.constructor.name})` };
      }
      return { node: el };
    }
    case "selector": {
      if (!action.selector) {
        return { node: null, error: "selector mode requires selector string" };
      }
      const el = queryOneDeep(action.selector);
      if (!el)
        return { node: null, error: `selector not found: ${action.selector}` };
      if (!(el instanceof HTMLElement)) {
        return { node: null, error: `selector matched non-HTMLElement (got ${el.constructor.name})` };
      }
      return { node: el };
    }
    default:
      return { node: null, error: `unknown screenshot mode: ${mode}` };
  }
}
async function handleDomScreenshot(action) {
  const { node, error } = resolveTarget(action);
  if (!node)
    return { success: false, error: error || "no target resolved" };
  const format = action.format === "jpeg" ? "jpeg" : "png";
  const qualityPct = typeof action.quality === "number" ? Math.max(1, Math.min(100, action.quality)) : 92;
  const basePixelRatio = typeof action.scale === "number" && action.scale > 0 ? action.scale : window.devicePixelRatio || 1;
  const mode = action.mode || "full";
  const isFull = mode === "full" || mode === "region";
  let width;
  let height;
  if (isFull) {
    width = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0);
    height = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
  } else {
    const rect = node.getBoundingClientRect();
    width = Math.max(1, Math.ceil(rect.width));
    height = Math.max(1, Math.ceil(rect.height));
  }
  let pixelRatio = basePixelRatio;
  const target = typeof action.target_max_long_edge === "number" && action.target_max_long_edge > 0 ? action.target_max_long_edge : undefined;
  if (target !== undefined) {
    const longEdgeCss = Math.max(width, height);
    if (longEdgeCss > 0 && longEdgeCss * pixelRatio > target) {
      pixelRatio = Math.max(0.05, target / longEdgeCss);
    }
  }
  try {
    const crop = mode === "region" && action.region ? action.region : undefined;
    const dataUrl = await nativeRenderToDataUrl(node, {
      width,
      height,
      pixelRatio,
      format,
      quality: qualityPct / 100,
      isFull,
      crop
    });
    const outWidth = Math.round((crop ? crop.width : width) * pixelRatio);
    const outHeight = Math.round((crop ? crop.height : height) * pixelRatio);
    return {
      success: true,
      data: { dataUrl, format, width: outWidth, height: outHeight, pixelRatio, mode }
    };
  } catch (err) {
    return { success: false, error: `dom render failed: ${describeRenderError(err)}` };
  }
}
function describeRenderError(err) {
  if (err instanceof Error && err.message)
    return err.message;
  if (typeof Event !== "undefined" && err instanceof Event) {
    const target = err.target;
    return `image load failed (${err.type}${target?.tagName ? ` on <${target.tagName.toLowerCase()}>` : ""}) — the rendered SVG could not be decoded, likely too large or a resource blocked`;
  }
  const s = typeof err === "string" ? err : String(err);
  if (!s || s === "undefined" || s === "null" || s === "[object Object]") {
    return "unknown render error (non-Error thrown)";
  }
  return s;
}

// extension/src/content.ts
init_sensitive();
var __interceptorContentGlobal = globalThis;
var __interceptorContentAlreadyLoaded = __interceptorContentGlobal.__interceptorContentLoaded === true;
__interceptorContentGlobal.__interceptorContentLoaded = true;
if (!__interceptorContentAlreadyLoaded)
  watchCredentialReveals(document);
if (!__interceptorContentAlreadyLoaded)
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === "execute_action") {
      handleAction(msg.action).then((result) => sendResponse(result?.success && (msg.action?.withTitle === true || msg.action?.withPage === true) ? { ...result, ...msg.action.withTitle === true ? { title: document.title } : {}, ...msg.action.withPage === true ? documentFacts() : {} } : result)).catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }
    if (msg.type === "get_state") {
      try {
        sendResponse(getPageState(msg.full));
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
      return true;
    }
  });
async function handleAction(action) {
  if (leftSite(action.checkedSite))
    return { success: false, delivered: false, error: "the page changed to another site; nothing was typed" };
  const warnDirty = getDomDirty() && !isReadAction(action.type) && (action.ref !== undefined || action.index !== undefined);
  if (!isReadAction(action.type)) {
    try {
      document.dispatchEvent(new CustomEvent(CH.act));
    } catch {}
  }
  const wantChanges = !!action.changes;
  if (wantChanges)
    cacheSnapshot();
  const result = await executeAction(action);
  const note = warnDirty ? "DOM has changed since last state read" : null;
  if (note && result.success)
    result.warning = result.warning ? `${result.warning}; ${note}` : note;
  if (wantChanges && result.success) {
    const diffResult = computeSnapshotDiff();
    if (diffResult.success)
      result.changes = diffResult.data;
  }
  return result;
}
async function executeAction(action) {
  try {
    switch (action.type) {
      case "get_state":
        return getPageState(action.full);
      case "click":
        return handleClick(action);
      case "click_selector":
        return handleClickSelector(action);
      case "dblclick":
        return handleDblclick(action);
      case "rightclick":
        return handleRightclick(action);
      case "drag":
        return handleDrag(action);
      case "file_upload":
        return handleFileUpload(action);
      case "file_upload_chunk":
        return handleFileUploadChunk(action);
      case "input_text":
        return handleInputText(action);
      case "submit_form":
        return handleSubmitForm(action);
      case "validate_form":
        return handleValidateForm(action);
      case "select_option":
      case "select_options":
        return handleSelectOption(action);
      case "check":
        return handleCheck(action);
      case "scroll":
        return handleScroll2(action);
      case "scroll_absolute":
        return handleScrollAbsolute(action);
      case "get_page_dimensions":
        return handleGetPageDimensions(action);
      case "scroll_to":
        return handleScrollTo(action);
      case "send_keys": {
        const keys = action.keys;
        const named = action.ref !== undefined || action.index !== undefined;
        const el = named ? resolveElement(action.index, action.ref) : null;
        if (named && !el)
          return staleElementError(action, "sent keys to");
        el?.focus();
        const target = el || document.activeElement || document.body;
        dispatchKeySequence(target, keys);
        return { success: true };
      }
      case "wait":
        return handleWait(action);
      case "wait_for":
        return handleWaitFor(action);
      case "extract_text":
        return handleExtractText(action);
      case "extract_markdown":
        return handleExtractMarkdown(action);
      case "extract_html":
        return handleExtractHtml(action);
      case "focus":
        return handleFocus(action);
      case "blur":
        return handleBlur(action);
      case "hover":
        return handleHover(action);
      case "query":
        return handleQuery(action);
      case "query_one":
        return handleQueryOne(action);
      case "attr_get":
        return handleAttrGet(action);
      case "attr_set":
        return handleAttrSet(action);
      case "style_get":
        return handleStyleGet(action);
      case "forms":
        return handleForms(action);
      case "links":
        return handleLinks(action);
      case "images":
        return handleImages(action);
      case "meta":
        return handleMeta(action);
      case "storage_read":
        return handleStorageRead(action);
      case "storage_write":
        return handleStorageWrite(action);
      case "storage_delete":
        return handleStorageDelete(action);
      case "clipboard_read":
        return handleClipboardRead(action);
      case "clipboard_write":
        return handleClipboardWrite(action);
      case "selection_get":
        return handleSelectionGet(action);
      case "selection_set":
        return handleSelectionSet(action);
      case "rect":
        return handleRect(action);
      case "exists":
        return handleExists(action);
      case "count":
        return handleCount(action);
      case "table_data":
        return handleTableData(action);
      case "page_info":
        return handlePageInfo(action);
      case "painted_frames":
        return handlePaintedFrames(action);
      case "get_a11y_tree": {
        const FULL_DEPTH = 15;
        const maxDepth = action.depth || FULL_DEPTH;
        const filter = action.filter || "interactive";
        const maxChars = action.maxChars || 50000;
        const includeStyle = action.includeStyle === true;
        const treeFormat = action.treeFormat === "compact" ? "compact" : "verbose";
        const wantsTarget = action.index !== undefined || action.ref !== undefined;
        pruneStaleRefs();
        const root = wantsTarget ? resolveElement(action.index, action.ref) : document.body;
        if (wantsTarget && !root)
          return staleElementError(action, "read");
        const treeOutput = buildA11yTree(root || document.body, 0, maxDepth, filter, includeStyle, treeFormat, { viewport: action.viewport === true });
        const truncated = treeOutput.length > maxChars ? treeOutput.slice(0, maxChars) + `
... (tree truncated at ${maxChars} chars: pass --viewport for what is on screen, scope with 'read e<ref>', or raise INTERCEPTOR_TREE_MAX_CHARS)` : treeOutput;
        const draw = (format) => buildA11yTree(document.body, 0, FULL_DEPTH, filter, false, format === "compact" ? "compact" : "verbose", { viewport: action.viewport === true });
        const remembered = wantsTarget || maxDepth === FULL_DEPTH && !includeStyle ? treeOutput : draw(treeFormat);
        setDomDirty(false);
        cacheSnapshot();
        const treeAdded = wantsTarget ? null : newTreeLines(`${filter}|${action.viewport === true}`, treeFormat, remembered, draw);
        return { success: true, data: truncated, ...treeAdded ? { treeAdded } : {} };
      }
      case "diff": {
        const textDiff = computeTextDiff() ?? {};
        const diffResult = computeSnapshotDiff();
        if (diffResult.success && typeof diffResult.data === "string") {
          const lines = diffResult.data === "no changes" ? [] : diffResult.data.split(`
`);
          const added = lines.filter((l) => l.startsWith("+ "));
          const removed = lines.filter((l) => l.startsWith("- "));
          const changed = lines.filter((l) => l.startsWith("~ "));
          return { success: true, data: { changes: lines.length, added, removed, changed, total: lines.length, ...textDiff } };
        }
        return diffResult;
      }
      case "find_element":
        return handleFindElement(action);
      case "dom_screenshot":
        return handleDomScreenshot(action);
      case "modals":
        return handleModals(action);
      case "panels":
        return handlePanels(action);
      case "click_at":
        return handleClickAt(action);
      case "what_at":
        return handleWhatAt(action);
      case "regions":
        return handleRegions(action);
      case "get_focus":
        return handleGetFocus(action);
      case "semantic_resolve":
        return handleSemanticResolve(action);
      case "find_and_click":
        return handleFindAndClick(action);
      case "find_and_type":
        return handleFindAndType(action);
      case "find_and_check":
        return handleFindAndCheck(action);
      case "scene_list":
      case "scene_click":
      case "scene_dblclick":
      case "scene_select":
      case "scene_hit":
      case "scene_selected":
      case "scene_text":
      case "scene_insert":
      case "scene_cursor_to":
      case "scene_cursor":
      case "scene_slide_list":
      case "scene_slide_goto":
      case "scene_slide_current":
      case "scene_notes":
      case "scene_render":
      case "scene_zoom":
      case "scene_profile":
        return await handleCanvasAction(action);
      case "wait_stable":
        return handleWaitStable(action);
      case "late_timers":
        return handleLateTimers();
      case "dom_quiet":
        return handleDomQuiet(action);
      case "condition_check":
        return handleConditionCheck(action);
      case "input_watch":
        return handleInputWatch(action);
      case "input_watch_read":
        return handleInputWatchRead();
      case "batch": {
        const actions = action.actions;
        if (!actions || !Array.isArray(actions))
          return { success: false, error: "batch requires actions array" };
        if (actions.length > 100)
          return { success: false, error: "batch limited to 100 sub-actions" };
        const stopOnError = !!action.stopOnError;
        const batchTimeout = action.timeout || 30000;
        const batchStart = Date.now();
        const results = [];
        for (const subAction of actions) {
          if (Date.now() - batchStart > batchTimeout) {
            results.push({ action: subAction.type, success: false, error: "batch timeout exceeded" });
            break;
          }
          try {
            const subResult = await executeAction(subAction);
            results.push({ action: subAction.type, success: subResult.success, data: subResult.data, error: subResult.error, warning: subResult.warning });
            if (!subResult.success && stopOnError)
              break;
          } catch (err) {
            results.push({ action: subAction.type, success: false, error: err.message });
            if (stopOnError)
              break;
          }
        }
        return { success: true, data: { results, elapsed: Date.now() - batchStart } };
      }
      case "evaluate":
        return { success: false, error: "evaluate is handled by background script — this should not be reached" };
      default:
        return { success: false, error: `unknown action type: ${action.type}` };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}
var _swKeepaliveLeader = true;
if (!__interceptorContentAlreadyLoaded)
  setInterval(() => {
    if (!_swKeepaliveLeader)
      return;
    try {
      chrome.runtime.sendMessage({ type: "sw_keepalive" }).then((resp) => {
        if (resp && resp.leader === false)
          _swKeepaliveLeader = false;
      }).catch(() => {});
    } catch {}
  }, 25000);
