// extension/src/background/electron-compat.ts
function installElectronCompat(c) {
  const lastError = () => c.runtime?.lastError?.message;
  const call = (fn, self2, args) => new Promise((resolve, reject) => {
    fn.apply(self2, [...args, (value) => {
      const err = lastError();
      if (err)
        reject(new Error(err));
      else
        resolve(value);
    }]);
  });
  const promisable = (ns, name) => {
    const fn = ns?.[name];
    if (typeof fn !== "function")
      return;
    ns[name] = function(...args) {
      if (typeof args[args.length - 1] === "function")
        return fn.apply(ns, args);
      return call(fn, ns, args);
    };
  };
  for (const name of ["get", "set", "remove", "clear"])
    promisable(c.storage?.local, name);
  const pathA = (what) => new Error(`${what} is not available on Electron Path 0: the app's extension host runs isolated, synchronous MV2 content scripts only. ` + "Use Path A: interceptor macos cdp launch <app> --port <N> --confirm, then interceptor macos cdp connect <N> --app <app>");
  const tabs = c.tabs;
  const nativeQuery = typeof tabs.query === "function" ? tabs.query : undefined;
  const nativeGet = tabs.get;
  const nativeExecute = tabs.executeScript;
  const ownPages = c.runtime.getURL("");
  const BATCH = 128;
  let ceiling = BATCH;
  async function probeTabs() {
    const found = [];
    for (let from = 1;from <= ceiling; from += BATCH) {
      const hits = (await Promise.all(Array.from({ length: BATCH }, (_, i) => call(nativeGet, tabs, [from + i]).catch(() => null)))).filter(Boolean);
      found.push(...hits);
      if (hits.length && from + BATCH > ceiling)
        ceiling += BATCH;
    }
    return found;
  }
  const isOwnPage = (t) => String(t.url ?? "").startsWith(ownPages);
  async function listTabs() {
    const found = nativeQuery ? await call(nativeQuery, tabs, [{}]) : await probeTabs();
    const pages = found.filter((t) => !isOwnPage(t)).sort((a, b) => a.id - b.id).map((t) => ({ ...t, groupId: -1 }));
    if (pages.length && !pages.some((t) => t.active))
      pages[0].active = true;
    return pages;
  }
  const promiseOnly = (name, args) => {
    if (args.some((a) => typeof a === "function"))
      throw new TypeError(`tabs.${name}: the Electron compatibility layer takes no callback; await the result`);
  };
  const FILTERS = new Set(["active", "groupId", "currentWindow", "lastFocusedWindow", "windowId", "windowType"]);
  tabs.query = async (info = {}, ...rest) => {
    promiseOnly("query", [info, ...rest]);
    const unknown = Object.keys(info).filter((k) => !FILTERS.has(k));
    if (unknown.length)
      throw pathA(`tabs.query filter '${unknown.join("', '")}'`);
    return (await listTabs()).filter((t) => (info.active === undefined || t.active === info.active) && (info.groupId === undefined || info.groupId === -1));
  };
  tabs.get = async (tabId, ...rest) => {
    promiseOnly("get", rest);
    const tab = await call(nativeGet, tabs, [tabId]);
    if (!tab || isOwnPage(tab))
      throw new Error(`No tab with id: ${tabId}.`);
    const first = (await listTabs())[0];
    return { ...tab, groupId: -1, active: tab.active === true || first?.id === tab.id };
  };
  for (const name of ["sendMessage", "update", "reload", "executeScript", "insertCSS"])
    promisable(tabs, name);
  const NET_BUFFER = /^(get|clear|set)_(net|page_comm|captured_headers|sse)/;
  const sendMessage = tabs.sendMessage;
  tabs.sendMessage = (tabId, msg, ...rest) => {
    if (!NET_BUFFER.test(String(msg?.type ?? "")))
      return sendMessage(tabId, msg, ...rest);
    const reply = { success: false, error: pathA("Passive network capture (net, sse, override)").message };
    const cb = rest[rest.length - 1];
    return typeof cb === "function" ? cb(reply) : Promise.resolve(reply);
  };
  for (const name of ["create", "remove", "duplicate", "move", "group", "ungroup", "discard", "goBack", "goForward", "captureVisibleTab"]) {
    if (typeof tabs[name] !== "function")
      tabs[name] = async () => {
        throw pathA(`tabs.${name} (tab and window management)`);
      };
  }
  const noopEvent = { addListener() {}, removeListener() {}, hasListener: () => false };
  for (const name of ["onUpdated", "onRemoved", "onActivated", "onCreated", "onReplaced"]) {
    if (!tabs[name])
      tabs[name] = noopEvent;
  }
  if (!c.declarativeNetRequest) {
    const refuse = async () => {
      throw pathA("declarativeNetRequest (screenshot, eval CSP bypass)");
    };
    c.declarativeNetRequest = { updateSessionRules: refuse, getSessionRules: refuse };
  }
  if (!c.scripting && typeof nativeExecute === "function") {
    c.scripting = {
      async executeScript(opts) {
        if (opts.world === "MAIN" || opts.func?.constructor?.name === "AsyncFunction") {
          throw pathA("A MAIN-world or async script (eval, screenshot)");
        }
        const { target } = opts;
        const what = opts.files?.length ? opts.files.map((file) => ({ file })) : opts.func ? [{ code: `(${opts.func.toString()})(...${JSON.stringify(opts.args ?? [])})` }] : [];
        const run = async (where) => {
          let results = [];
          for (const script of what)
            results = await call(nativeExecute, tabs, [target.tabId, { ...where, ...script }]) ?? [];
          return results;
        };
        if (target.frameIds?.length) {
          const out = [];
          for (const frameId of target.frameIds)
            out.push({ frameId, result: (await run({ frameId }))[0] });
          return out;
        }
        const results = await run(target.allFrames ? { allFrames: true } : {});
        return results.map((result, i) => ({ frameId: i === 0 ? 0 : -1, result }));
      }
    };
  }
  if (!c.windows) {
    const win = { id: 0, focused: true, type: "normal", state: "normal", incognito: false, alwaysOnTop: false };
    const one = async () => win;
    c.windows = { getAll: async () => [win], get: one, getCurrent: one, getLastFocused: one, WINDOW_ID_CURRENT: -2, WINDOW_ID_NONE: -1 };
  }
}
if (typeof chrome !== "undefined")
  installElectronCompat(chrome);

// extension/src/background/brand-tab-group.ts
var VALID_COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
var DEFAULT_TAB_GROUP_TITLE = "interceptor";
var DEFAULT_TAB_GROUP_COLOR = "cyan";
var SESSION_PREV_TITLE_KEY = "brandTabGroupPrevTitle";
var cachedTitle = DEFAULT_TAB_GROUP_TITLE;
var cachedColor = DEFAULT_TAB_GROUP_COLOR;
function normalizeColor(color) {
  return typeof color === "string" && VALID_COLORS.includes(color) ? color : DEFAULT_TAB_GROUP_COLOR;
}
function getTabGroupTitle() {
  return cachedTitle;
}
function getTabGroupColor() {
  return normalizeColor(cachedColor);
}
function sessionArea() {
  const storage = chrome.storage;
  return storage.session;
}
async function getPreviousTitle() {
  try {
    const area = sessionArea();
    if (!area)
      return;
    const stored = await area.get(SESSION_PREV_TITLE_KEY);
    const v = stored?.[SESSION_PREV_TITLE_KEY];
    return typeof v === "string" ? v : undefined;
  } catch {
    return;
  }
}
async function getCandidateTitles() {
  const titles = new Set;
  titles.add(cachedTitle);
  const prev = await getPreviousTitle();
  if (prev)
    titles.add(prev);
  titles.add(DEFAULT_TAB_GROUP_TITLE);
  return [...titles];
}

// extension/src/background/tab-group.ts
var interceptorGroupId = null;
function hasTabGroupApi() {
  return !!chrome.tabGroups && typeof chrome.tabGroups.query === "function";
}
async function isTabInNormalWindow(tabId) {
  if (!chrome.windows || typeof chrome.windows.get !== "function")
    return true;
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.windowId === undefined)
      return true;
    const win = await chrome.windows.get(tab.windowId);
    return win.type === undefined || win.type === "normal";
  } catch {
    return true;
  }
}
async function createGroupInTabWindow(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => {
    return;
  });
  return chrome.tabs.group(tab?.windowId !== undefined ? { tabIds: tabId, createProperties: { windowId: tab.windowId } } : { tabIds: tabId });
}
var GROUP_LABEL_RE = /^[A-Za-z0-9_-]{1,32}$/;
var SESSION_NAMED_GROUPS_KEY = "namedTabGroups";
var SESSION_RETAINED_TABS_KEY = "failedTransferTabs";
var namedGroups = new Map;
var transferringGroups = new Set;
var transferringTabs = new Map;
function transferringTabOwner(tabId) {
  return transferringTabs.get(tabId);
}
var namedGroupsHydrated;
function sessionArea2() {
  const storage = chrome.storage;
  return storage.session;
}
function hydrateNamedGroups() {
  return namedGroupsHydrated ??= readNamedGroups();
}
async function readNamedGroups() {
  try {
    const area = sessionArea2();
    if (!area)
      return;
    const stored = await area.get([SESSION_NAMED_GROUPS_KEY, SESSION_RETAINED_TABS_KEY]);
    const raw = stored?.[SESSION_NAMED_GROUPS_KEY];
    if (raw && typeof raw === "object") {
      for (const [label, gid] of Object.entries(raw)) {
        if (GROUP_LABEL_RE.test(label) && typeof gid === "number")
          namedGroups.set(label, gid);
      }
    }
    const retained = stored?.[SESSION_RETAINED_TABS_KEY];
    if (retained && typeof retained === "object") {
      for (const [id, label] of Object.entries(retained)) {
        if (!/^[0-9]+$/.test(id) || typeof label !== "string" || !GROUP_LABEL_RE.test(label))
          continue;
        const tab = await chrome.tabs.get(Number(id)).catch(() => null);
        if (tab?.groupId === -1)
          transferringTabs.set(Number(id), label);
      }
    }
  } catch {}
}
async function persistNamedGroups() {
  try {
    const area = sessionArea2();
    if (!area)
      return;
    await area.set({ [SESSION_NAMED_GROUPS_KEY]: Object.fromEntries(namedGroups), [SESSION_RETAINED_TABS_KEY]: Object.fromEntries(transferringTabs) });
  } catch {}
}
function groupTitleFor(label) {
  return `${getTabGroupTitle()}-${label}`;
}
function colorForLabel(label) {
  let h = 0;
  for (let i = 0;i < label.length; i++)
    h = h * 31 + label.charCodeAt(i) >>> 0;
  return VALID_COLORS[h % VALID_COLORS.length];
}
async function purgeNamedGroupEntry(label) {
  namedGroups.delete(label);
  await persistNamedGroups();
  try {
    const area = sessionArea2();
    if (area)
      await area.remove(`activeTabId:${label}`);
  } catch {}
}
async function ensureNamedGroup(label) {
  if (transferringGroups.has(label))
    throw new Error(`group '${label}' transfer in progress; retry after it completes`);
  if (!hasTabGroupApi())
    return -1;
  await hydrateNamedGroups();
  const known = namedGroups.get(label);
  if (known !== undefined) {
    try {
      await chrome.tabGroups.get(known);
      return known;
    } catch {
      await purgeNamedGroupEntry(label);
    }
  }
  const title = groupTitleFor(label);
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  const match = groups.find((g) => g.title === title);
  if (match) {
    namedGroups.set(label, match.id);
    await persistNamedGroups();
    return match.id;
  }
  return -1;
}
async function readoptNamedGroups(live) {
  if (!hasTabGroupApi())
    return;
  await hydrateNamedGroups();
  const groups = live ?? await chrome.tabGroups.query({}).catch(() => []);
  const prefix = groupTitleFor("");
  for (const g of groups) {
    if (typeof g.title !== "string" || !g.title.startsWith(prefix))
      continue;
    const label = g.title.slice(prefix.length);
    if (GROUP_LABEL_RE.test(label) && !transferringGroups.has(label) && labelForGroupId(g.id) === null && g.id !== interceptorGroupId) {
      await ensureNamedGroup(label);
    }
  }
}
function addTabToNamedGroup(tabId, label, colorOverride) {
  return serializeGroupAdd(label, () => addTabToNamedGroupSerialized(tabId, label, colorOverride));
}
async function addTabToNamedGroupSerialized(tabId, label, colorOverride) {
  if (!hasTabGroupApi() || typeof chrome.tabs.group !== "function")
    return -1;
  if (!await isTabInNormalWindow(tabId))
    return -1;
  let groupId = await ensureNamedGroup(label);
  try {
    if (groupId === -1) {
      groupId = await createGroupInTabWindow(tabId);
      const color = typeof colorOverride === "string" && VALID_COLORS.includes(colorOverride) ? normalizeColor(colorOverride) : colorForLabel(label);
      await chrome.tabGroups.update(groupId, {
        title: groupTitleFor(label),
        color
      });
      namedGroups.set(label, groupId);
      await persistNamedGroups();
    } else {
      await chrome.tabs.group({ tabIds: tabId, groupId });
    }
  } catch (err) {
    console.warn(`addTabToNamedGroup: skipping group '${label}' (tab=${tabId}):`, err);
    return -1;
  }
  return groupId;
}
async function moveNamedGroupToWindow(label, windowId) {
  if (!hasTabGroupApi() || ![chrome.tabs.ungroup, chrome.tabs.move, chrome.tabs.group].every((fn) => typeof fn === "function"))
    return;
  await serializeGroupAdd(label, async () => {
    const groupId = await ensureNamedGroup(label);
    if (groupId === -1)
      return -1;
    let ids = [];
    let replacement = groupId;
    let group;
    try {
      group = await chrome.tabGroups.get(groupId);
      if (group.windowId === windowId)
        return groupId;
      const destination = await chrome.windows.get(windowId);
      if (destination.type !== "normal")
        throw new Error("the destination must be a normal window");
      ids = (await chrome.tabs.query({ groupId })).sort((a, b) => a.index - b.index).map((tab) => tab.id).filter((id) => typeof id === "number");
      if (ids.length === 0)
        return groupId;
      transferringGroups.add(label);
      for (const id of ids)
        transferringTabs.set(id, label);
      namedGroups.delete(label);
      await chrome.tabs.ungroup(ids);
      await chrome.tabs.move(ids, { windowId, index: -1 });
      replacement = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId } });
      namedGroups.set(label, replacement);
      await chrome.tabGroups.update(replacement, { title: group.title, color: group.color, collapsed: group.collapsed });
      await persistNamedGroups();
      return replacement;
    } catch (err) {
      const recovered = [];
      if (await chrome.tabGroups.get(replacement).catch(() => null)) {
        namedGroups.set(label, replacement);
        if (group)
          await chrome.tabGroups.update(replacement, { title: group.title, color: group.color, collapsed: group.collapsed }).catch(() => {});
      } else if (group && ids.length) {
        const survivors = (await Promise.all(ids.map((id) => chrome.tabs.get(id).catch(() => null)))).filter((tab) => !!tab);
        const host = survivors.some((tab) => tab.windowId === windowId) ? windowId : group.windowId;
        try {
          const members = survivors.map((tab) => tab.id);
          if (members.length) {
            const id = await chrome.tabs.group({ tabIds: members, createProperties: { windowId: host } });
            namedGroups.set(label, id);
            await chrome.tabGroups.update(id, { title: group.title, color: group.color, collapsed: group.collapsed });
            recovered.push(`${label}:window ${host}`);
          }
        } catch (recoveryError) {
          recovered.push(`regroup failed: ${String(recoveryError)}`);
        }
      }
      await persistNamedGroups();
      const placement = await Promise.all(ids.map(async (id) => {
        const tab = await chrome.tabs.get(id).catch(() => null);
        return tab ? `${id}:window ${tab.windowId}, group ${tab.groupId}` : `${id}:unavailable`;
      }));
      throw new Error(`group '${label}' transfer to window ${windowId} failed: ${String(err)}; no tabs were closed; ${recovered.join("; ")}; ${placement.length ? placement.join(", ") : "read window list for current placement"}`);
    } finally {
      transferringGroups.delete(label);
      for (const id of ids) {
        const tab = await chrome.tabs.get(id).catch(() => null);
        if (!tab || tab.groupId === namedGroups.get(label))
          transferringTabs.delete(id);
      }
      await persistNamedGroups();
    }
  });
}
var SESSION_POPUPS_KEY = "popupOwners";
var popupOwners;
function loadPopupOwners() {
  return popupOwners ??= (async () => {
    const stored = await sessionArea2()?.get(SESSION_POPUPS_KEY).catch(() => {
      return;
    });
    return new Map(Object.entries(stored?.[SESSION_POPUPS_KEY] ?? {}).map(([id, label]) => [Number(id), label]));
  })();
}
async function savePopupOwners(owners) {
  await sessionArea2()?.set({ [SESSION_POPUPS_KEY]: Object.fromEntries(owners) }).catch(() => {
    return;
  });
}
async function popupOwner(tabId) {
  const owner = (await loadPopupOwners()).get(tabId);
  if (owner === undefined)
    return;
  if (!await isTabInNormalWindow(tabId))
    return owner;
  await forgetPopup(tabId);
  return;
}
async function popupsOf(label) {
  const ids = [...(await loadPopupOwners()).keys()];
  const owners = await Promise.all(ids.map(popupOwner));
  return ids.filter((_, i) => owners[i] === label);
}
async function forgetPopup(tabId) {
  const owners = await loadPopupOwners();
  if (owners.delete(tabId))
    await savePopupOwners(owners);
}
async function isTabInNamedGroup(tabId, label) {
  if (!hasTabGroupApi())
    return true;
  if (await popupOwner(tabId) === label)
    return true;
  const groupId = await ensureNamedGroup(label);
  if (groupId === -1)
    return false;
  const tab = await chrome.tabs.get(tabId);
  return tab.groupId === groupId;
}
async function isTabInAnyManagedGroup(tabId) {
  if (!hasTabGroupApi())
    return true;
  if (await popupOwner(tabId) !== undefined)
    return true;
  const tab = await chrome.tabs.get(tabId);
  if (interceptorGroupId === null)
    await ensureInterceptorGroup();
  if (interceptorGroupId !== null && tab.groupId === interceptorGroupId)
    return true;
  await hydrateNamedGroups();
  for (const gid of namedGroups.values()) {
    if (tab.groupId === gid)
      return true;
  }
  return false;
}
function anyManagedGroupKnown() {
  return interceptorGroupId !== null || namedGroups.size > 0 || transferringGroups.size > 0 || transferringTabs.size > 0;
}
async function managedGroupWindows(label) {
  const hosting = new Map;
  let own;
  if (!hasTabGroupApi())
    return { hosting };
  try {
    await hydrateNamedGroups();
    const candidates = await getCandidateTitles();
    const prefix = groupTitleFor("");
    const groups = await chrome.tabGroups.query({}).catch(() => []);
    for (const g of groups) {
      const title = typeof g.title === "string" ? g.title : "";
      const isDefault = g.id === interceptorGroupId || candidates.includes(title);
      const isNamed = labelForGroupId(g.id) !== null || title.startsWith(prefix) && GROUP_LABEL_RE.test(title.slice(prefix.length));
      if (!isDefault && !isNamed)
        continue;
      hosting.set(g.windowId, (hosting.get(g.windowId) ?? 0) + 1);
      const isOwn = label ? namedGroups.get(label) === g.id || title === groupTitleFor(label) : isDefault;
      if (isOwn && own === undefined)
        own = g.windowId;
    }
  } catch {}
  return { own, hosting };
}
function labelForGroupId(groupId) {
  for (const [label, gid] of namedGroups) {
    if (gid === groupId)
      return label;
  }
  return null;
}
async function ensureInterceptorGroup() {
  if (!hasTabGroupApi())
    return -1;
  if (interceptorGroupId !== null) {
    try {
      await chrome.tabGroups.get(interceptorGroupId);
      return interceptorGroupId;
    } catch {
      interceptorGroupId = null;
    }
  }
  const candidates = await getCandidateTitles();
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  const match = groups.find((g) => typeof g.title === "string" && candidates.includes(g.title));
  if (match) {
    interceptorGroupId = match.id;
    return interceptorGroupId;
  }
  return -1;
}
var groupAddChains = new Map;
function serializeGroupAdd(key, op) {
  const prev = groupAddChains.get(key) ?? Promise.resolve(-1);
  const next = prev.then(op, op);
  groupAddChains.set(key, next);
  next.finally(() => {
    if (groupAddChains.get(key) === next)
      groupAddChains.delete(key);
  }).catch(() => {});
  return next;
}
function addTabToInterceptorGroup(tabId) {
  return serializeGroupAdd("", () => addTabToInterceptorGroupSerialized(tabId));
}
async function addTabToInterceptorGroupSerialized(tabId) {
  let groupId = await ensureInterceptorGroup();
  if (groupId === -1 && (!hasTabGroupApi() || typeof chrome.tabs.group !== "function"))
    return -1;
  if (!await isTabInNormalWindow(tabId))
    return -1;
  try {
    if (groupId === -1) {
      groupId = await createGroupInTabWindow(tabId);
      await chrome.tabGroups.update(groupId, {
        title: getTabGroupTitle(),
        color: getTabGroupColor()
      });
      interceptorGroupId = groupId;
    } else {
      await chrome.tabs.group({ tabIds: tabId, groupId });
    }
  } catch (err) {
    console.warn(`addTabToInterceptorGroup: skipping group (tab=${tabId}):`, err);
    return -1;
  }
  return groupId;
}
async function ungroupBeforeClose(tabIds) {
  if (tabIds.length === 0 || !hasTabGroupApi() || typeof chrome.tabs.ungroup !== "function")
    return;
  try {
    await ensureInterceptorGroup();
    await readoptNamedGroups();
    const managed = new Set(namedGroups.values());
    if (interceptorGroupId !== null)
      managed.add(interceptorGroupId);
    const closing = new Set(tabIds);
    const emptied = [];
    for (const groupId of managed) {
      const members = (await chrome.tabs.query({ groupId })).map((t) => t.id).filter((id) => typeof id === "number");
      if (members.length > 0 && members.every((id) => closing.has(id)))
        emptied.push(...members);
    }
    if (emptied.length > 0)
      await chrome.tabs.ungroup(emptied);
  } catch (err) {
    console.warn("ungroupBeforeClose: the closed group may stay behind as a saved group:", err);
  }
}
async function removeTabsAndEmptiedGroups(tabIds, popups = new Map) {
  await ungroupBeforeClose(tabIds);
  const owners = await Promise.all([...popups.keys()].map(popupOwner));
  const ids = [...tabIds, ...[...popups].filter(([, label], i) => owners[i] === label).map(([id]) => id)];
  if (ids.length > 0)
    await chrome.tabs.remove(ids);
  return ids.length;
}
async function isTabInInterceptorGroup(tabId) {
  if (!hasTabGroupApi())
    return true;
  const tab = await chrome.tabs.get(tabId);
  if (interceptorGroupId === null)
    await ensureInterceptorGroup();
  return interceptorGroupId !== null && tab.groupId === interceptorGroupId;
}
var SENSITIVE_ACTIONS = new Set([
  "evaluate",
  "cookies_get",
  "cookies_set",
  "cookies_delete",
  "storage_read",
  "storage_write",
  "storage_delete"
]);
async function verifyTabUrl(tabId, expectedUrl) {
  if (!expectedUrl)
    return null;
  const tab = await chrome.tabs.get(tabId);
  if (tab.url && tab.url !== expectedUrl) {
    return `tab URL changed since last state read — expected ${expectedUrl}, got ${tab.url}`;
  }
  return null;
}

// shared/content-script-retry.ts
var REPLY_CHANNEL_CLOSED = /message (?:port|channel) (?:is )?closed/i;
function shouldRetryContentScript(error) {
  if (!error)
    return false;
  return error.includes("Receiving end does not exist") || error.includes("Could not establish connection") || error.includes("disconnected port") || REPLY_CHANNEL_CLOSED.test(error) || error.includes("no response from content script");
}
var INPUT_ACTIONS = new Set([
  "click",
  "click_selector",
  "click_at",
  "dblclick",
  "rightclick",
  "drag",
  "input_text",
  "send_keys",
  "select_option",
  "select_options",
  "check",
  "submit_form",
  "validate_form",
  "file_upload",
  "file_upload_chunk",
  "find_and_click",
  "find_and_type",
  "find_and_check",
  "scene_click",
  "scene_dblclick",
  "scene_select",
  "scene_insert"
]);
function isResponseLoss(error) {
  if (!error)
    return false;
  return REPLY_CHANNEL_CLOSED.test(error) || error.includes("disconnected port") || error.includes("no response from content script");
}

// extension/src/background/content-bridge.ts
async function injectContentScript(tabId, frameId) {
  try {
    const target = frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId };
    await chrome.scripting.executeScript({ target, files: ["content.js"] });
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
var NAVIGATION_CAPABLE_ACTIONS = new Set(["click", "click_at", "dblclick", "find_and_click", "click_selector", "submit_form"]);
async function sendToContentScriptOnce(tabId, action, frameId) {
  const watchesNavigation = NAVIGATION_CAPABLE_ACTIONS.has(action.type);
  let initialUrl;
  if (watchesNavigation) {
    try {
      initialUrl = (await chrome.tabs.get(tabId)).url;
    } catch {}
  }
  return new Promise((resolve) => {
    let settled = false;
    let navigationFailureTimer = null;
    let navigationListener = null;
    const finish = (result) => {
      if (settled)
        return;
      settled = true;
      if (navigationFailureTimer)
        clearTimeout(navigationFailureTimer);
      if (navigationListener)
        chrome.tabs.onUpdated.removeListener(navigationListener);
      resolve(result);
    };
    const navigationResult = (url) => ({
      success: true,
      data: { navigated: true, url }
    });
    if (watchesNavigation) {
      navigationListener = (updatedTabId, changeInfo, tab) => {
        if (updatedTabId !== tabId)
          return;
        if (changeInfo.status !== "loading" && typeof changeInfo.url !== "string")
          return;
        finish(navigationResult(changeInfo.url ?? tab.url));
      };
      chrome.tabs.onUpdated.addListener(navigationListener);
    }
    const targetFrame = frameId !== undefined ? frameId : 0;
    chrome.tabs.sendMessage(tabId, { type: "execute_action", action }, { frameId: targetFrame }, (response) => {
      if (chrome.runtime.lastError) {
        const error = chrome.runtime.lastError.message;
        if (watchesNavigation && shouldRetryContentScript(error)) {
          navigationFailureTimer = setTimeout(async () => {
            try {
              const tab = await chrome.tabs.get(tabId);
              if (tab.status === "loading" || typeof initialUrl === "string" && typeof tab.url === "string" && tab.url !== initialUrl) {
                finish(navigationResult(tab.url));
                return;
              }
            } catch {}
            finish({ success: false, error });
          }, 250);
        } else {
          finish({ success: false, error });
        }
      } else {
        finish(response ?? { success: false, error: "no response from content script" });
      }
    });
  });
}
function isChromeRestrictedInjectError(error) {
  if (!error)
    return false;
  return /Cannot access (?:contents of )?(?:url|chrome|edge|brave|webstore)/i.test(error) || /chrome:\/\/|chrome-untrusted:\/\/|edge:\/\/|brave:\/\//i.test(error) || /chromewebstore\.google\.com|chrome\.google\.com\/webstore/i.test(error) || /Extensions cannot be added to/i.test(error);
}
async function sendToContentScript(tabId, action, frameId) {
  const refused = (result) => !result.success && result.delivered === false;
  const first = await sendToContentScriptOnce(tabId, action, frameId);
  if (first.success || refused(first) || !shouldRetryContentScript(first.error))
    return first;
  const firstGuard = await inputReplayGuard(tabId, action, first);
  if (firstGuard)
    return firstGuard;
  await new Promise((resolve) => setTimeout(resolve, 250));
  const retryWithoutInject = await sendToContentScriptOnce(tabId, action, frameId);
  if (retryWithoutInject.success || refused(retryWithoutInject))
    return retryWithoutInject;
  const secondGuard = await inputReplayGuard(tabId, action, retryWithoutInject);
  if (secondGuard)
    return secondGuard;
  if (!shouldRetryContentScript(retryWithoutInject.error))
    return retryWithoutInject;
  const injected = await injectContentScript(tabId, frameId);
  if (!injected.success) {
    if (isChromeRestrictedInjectError(injected.error)) {
      return {
        success: false,
        error: `tab ${tabId} has no content script and could not be re-injected (likely a chrome://, edge://, brave://, or Chrome Web Store page). Use 'interceptor open <url>' for a fresh tab.`
      };
    }
    return {
      success: false,
      error: `content script unavailable on tab ${tabId} and reinjection failed: ${injected.error}`
    };
  }
  const retried = await sendToContentScriptOnce(tabId, action, frameId);
  if (retried.success || refused(retried))
    return retried;
  const thirdGuard = await inputReplayGuard(tabId, action, retried);
  if (thirdGuard)
    return thirdGuard;
  return {
    success: false,
    error: `content script re-injected on tab ${tabId} but action still failed: ${retried.error || "unknown error"}`
  };
}
async function inputReplayGuard(tabId, action, attempt) {
  if (attempt.success || !INPUT_ACTIONS.has(action.type) || !isResponseLoss(attempt.error))
    return null;
  let navigating = false;
  try {
    navigating = (await chrome.tabs.get(tabId)).status === "loading";
  } catch {}
  if (navigating) {
    return {
      success: true,
      data: `${action.type} delivered; the page began navigating before the reply arrived`,
      warning: "reply channel closed during navigation — re-read page state to confirm the outcome"
    };
  }
  return {
    success: false,
    error: `${action.type} was delivered but the reply channel closed (${attempt.error}) — not auto-retried to avoid firing it twice; re-read page state to confirm the outcome, then retry deliberately`
  };
}
async function sendNetDirect(tabId, msg, { retry = true } = {}) {
  const sendOnce = () => new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ success: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response ?? { success: false, error: "no response from content script" });
      }
    });
  });
  const first = await sendOnce();
  if (!retry || first.success || !shouldRetryContentScript(first.error))
    return first;
  const injected = await injectContentScript(tabId, 0);
  if (!injected.success) {
    return {
      success: false,
      error: `content script unavailable on tab ${tabId} and reinjection failed: ${injected.error}`
    };
  }
  const retried = await sendOnce();
  if (retried.success)
    return retried;
  return {
    success: false,
    error: `content script re-injected on tab ${tabId} but message still failed: ${retried.error || "unknown error"}`
  };
}
async function sendNetAllFrames(tabId, msg) {
  const top = await sendNetDirect(tabId, msg);
  const nav = chrome.webNavigation;
  if (!top.success || typeof nav?.getAllFrames !== "function")
    return top;
  let frames = [];
  try {
    frames = await nav.getAllFrames({ tabId }) ?? [];
  } catch {}
  const children = frames.filter((f) => f.frameId !== 0);
  if (!children.length)
    return top;
  const replies = await Promise.all(children.map((f) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 1500);
    chrome.tabs.sendMessage(tabId, msg, { frameId: f.frameId }, (reply) => {
      chrome.runtime.lastError;
      clearTimeout(timer);
      resolve(reply);
    });
  })));
  if (!Array.isArray(top.data))
    return top;
  const at = (e) => {
    const r = e;
    return r?.timestamp ?? r?.startTime ?? 0;
  };
  const merged = [...top.data, ...replies.flatMap((r) => r?.success && Array.isArray(r.data) ? r.data : [])];
  return { ...top, data: merged.sort((a, b) => at(a) - at(b)) };
}
function waitForTabLoad(tabId, timeoutMs = 15000, nav = webNavigationEvents(), alreadyLoaded) {
  return new Promise((resolve) => {
    const start = Date.now();
    const stage1Timeout = Math.min(timeoutMs, 1e4);
    let finished = false;
    let committed = false;
    const finish = async (settledOn, minRemaining = 0) => {
      if (finished)
        return;
      finished = true;
      clearTimeout(hardTimer);
      clearTimeout(stage1Timer);
      if (pollTimer)
        clearInterval(pollTimer);
      chrome.tabs.onUpdated.removeListener(listener);
      nav.committed?.removeListener(onCommitted);
      nav.domContentLoaded?.removeListener(onDomContentLoaded);
      const ready = settledOn !== "timeout" && await probeContentReady(tabId, Math.max(timeoutMs - (Date.now() - start), minRemaining));
      resolve({ ready, elapsed: Date.now() - start, settledOn });
    };
    const hardTimer = setTimeout(() => {
      finish("timeout");
    }, timeoutMs);
    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete")
        finish("complete", 2000);
    }
    function onCommitted(d) {
      if (d.tabId === tabId && d.frameId === 0)
        committed = true;
    }
    function onDomContentLoaded(d) {
      if (d.tabId === tabId && d.frameId === 0 && committed)
        finish("dom", 2000);
    }
    const stage1Timer = setTimeout(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab && tab.status === "complete")
        finish("complete", 2000);
    }, stage1Timeout);
    chrome.tabs.onUpdated.addListener(listener);
    nav.committed?.addListener(onCommitted);
    nav.domContentLoaded?.addListener(onDomContentLoaded);
    let polling = false;
    const pollTimer = alreadyLoaded ? setInterval(async () => {
      if (polling || finished)
        return;
      polling = true;
      try {
        if (await alreadyLoaded())
          finish("complete", 2000);
      } catch {} finally {
        polling = false;
      }
    }, 100) : undefined;
  });
}
function webNavigationEvents() {
  const wn = chrome.webNavigation;
  return { committed: wn?.onCommitted, domContentLoaded: wn?.onDOMContentLoaded };
}
async function waitStable(tabId, debounceMs = 200, timeoutMs = 5000, frameId) {
  const start = Date.now();
  const quiet = () => sendToContentScript(tabId, { type: "dom_quiet" }, frameId);
  let read = await quiet();
  try {
    while (read.success) {
      const { quietMs, mutations } = read.data;
      const elapsed = Date.now() - start;
      if (quietMs >= debounceMs)
        return { success: true, data: { stable: true, elapsed, mutations } };
      if (elapsed >= timeoutMs)
        return { success: true, data: { stable: false, elapsed, mutations } };
      await new Promise((r) => setTimeout(r, Math.min(debounceMs - quietMs, timeoutMs - elapsed)));
      read = await quiet();
    }
    return read;
  } finally {
    sendToContentScriptOnce(tabId, { type: "dom_quiet", stop: true }, frameId).catch(() => {});
  }
}
async function probeContentReady(tabId, timeoutMs) {
  try {
    const result = await waitStable(tabId, 500, Math.min(timeoutMs, 5000));
    return result.success && (result.data?.stable ?? true);
  } catch {
    return false;
  }
}
function describeCondition(a) {
  switch (a.kind) {
    case "text":
      return `text "${a.text}"`;
    case "gone":
      return `text "${a.text}" to disappear`;
    case "url":
      return `the URL to contain "${a.text}"`;
    case "selector":
      return typeof a.count === "number" ? `${a.count} or more matches for ${a.selector}` : `an element matching ${a.selector}`;
    case "gone_selector":
      return `no element matching ${a.selector}`;
    default:
      return String(a.kind);
  }
}
var SINGLE_CHECK_MS = 5000;
var STARVED_POLL_MS = 50;
async function waitCondition(tabId, action, frameId, pollMs = 100) {
  const timeout = Math.max(0, Number(action.timeout ?? 1e4) || 0);
  const start = Date.now();
  let observed = "not checked";
  let readable = false;
  let polls = 0;
  for (;; ) {
    let met = false;
    if (action.kind === "url") {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const url = tab?.url ?? "";
      met = url.includes(String(action.text ?? ""));
      readable = !!tab;
      observed = `URL is ${url || "(unknown)"}`;
    } else {
      const check = sendToContentScriptOnce(tabId, { type: "condition_check", kind: action.kind, text: action.text, selector: action.selector, count: action.count }, frameId).catch((err) => ({ success: false, error: err.message }));
      let timer;
      let deadlineWon = false;
      const bound = timeout === 0 ? SINGLE_CHECK_MS : Math.max(1, timeout - (Date.now() - start));
      const reply = await Promise.race([
        check,
        new Promise((r) => {
          timer = setTimeout(() => {
            deadlineWon = true;
            r({ success: false, error: "the page did not answer" });
          }, bound);
        })
      ]);
      if (timer !== undefined)
        clearTimeout(timer);
      if (reply.success) {
        const d = reply.data;
        met = d?.met === true;
        readable = true;
        observed = d?.observed ?? observed;
      } else if (/unknown wait condition|invalid selector/.test(reply.error ?? "")) {
        return { success: false, error: reply.error };
      } else if (deadlineWon && timeout > 0 && bound < STARVED_POLL_MS && polls > 0) {} else {
        readable = false;
        observed = `page not readable yet (${reply.error ?? "no reply"})`;
      }
      polls++;
    }
    const elapsed = Date.now() - start;
    if (met)
      return { success: true, data: { met: true, elapsed, observed } };
    if (elapsed >= timeout) {
      return {
        success: false,
        error: timeout === 0 ? `not met: ${describeCondition(action)}; ${observed}` : `timed out after ${timeout} ms waiting for ${describeCondition(action)}; last seen: ${observed}`,
        data: { met: readable ? false : null, elapsed, observed }
      };
    }
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(1, timeout - elapsed))));
  }
}

// extension/src/background/offscreen.ts
var OFFSCREEN_IDLE_MS = 30000;
var offscreenIdleTimer = null;
async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"]
  });
  if (contexts.length > 0) {
    resetOffscreenTimer();
    return;
  }
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["BLOBS"],
    justification: "Image crop, stitch, and diff operations"
  });
  resetOffscreenTimer();
}
function resetOffscreenTimer() {
  if (offscreenIdleTimer)
    clearTimeout(offscreenIdleTimer);
  offscreenIdleTimer = setTimeout(async () => {
    try {
      await chrome.offscreen.closeDocument();
    } catch {}
    offscreenIdleTimer = null;
  }, OFFSCREEN_IDLE_MS);
}
async function sendToOffscreen(msg) {
  await ensureOffscreen();
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ ...msg, target: "offscreen" }, resolve);
  });
}

// extension/src/background/session-rules.ts
var SCREENSHOT_CORS_RULE_ID = 920000;
var queue = Promise.resolve();
var tabScopedRules = true;
function tabScopedSessionRulesSupported() {
  return tabScopedRules;
}
function withSessionRules(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {
    return;
  });
  return run;
}
function planSessionRulePrune(rules, isOpen) {
  const removeRuleIds = [];
  const addRules = [];
  for (const rule of rules) {
    const tabIds = rule.condition?.tabIds;
    if (!tabIds?.length)
      continue;
    const keep = tabIds.filter((id) => id < 0 || isOpen(id));
    if (keep.length === tabIds.length)
      continue;
    removeRuleIds.push(rule.id);
    if (keep.length)
      addRules.push({ ...rule, condition: { ...rule.condition, tabIds: keep } });
  }
  return { removeRuleIds, addRules };
}
async function applyPrune(rules, isOpen) {
  const plan = planSessionRulePrune(rules, isOpen);
  if (plan.removeRuleIds.length)
    await chrome.declarativeNetRequest.updateSessionRules(plan);
}
function pruneClosedTab(tabId) {
  return withSessionRules(async () => applyPrune(await chrome.declarativeNetRequest.getSessionRules(), (id) => id !== tabId));
}
function isAbandonedScreenshotRule(rule) {
  if (rule.id === SCREENSHOT_CORS_RULE_ID)
    return true;
  const tabIds = rule.condition?.tabIds;
  return tabIds?.length === 1 && rule.id - tabIds[0] === SCREENSHOT_CORS_RULE_ID && rule.action?.type === "modifyHeaders" && (rule.action.responseHeaders ?? []).some((h) => h.header.toLowerCase() === "access-control-allow-origin" && h.operation === "set");
}
function pruneSessionRulesForClosedTabs() {
  return withSessionRules(async () => {
    const all = await chrome.declarativeNetRequest.getSessionRules();
    const abandoned = all.filter(isAbandonedScreenshotRule).map((rule) => rule.id);
    const rules = all.filter((rule) => !abandoned.includes(rule.id));
    const open = new Set((await chrome.tabs.query({})).map((tab) => tab.id));
    const plan = planSessionRulePrune(rules, (id) => open.has(id));
    const removeRuleIds = [...abandoned, ...plan.removeRuleIds];
    if (removeRuleIds.length)
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: plan.addRules });
  });
}
function registerSessionRuleCleanup() {
  try {
    chrome.tabs?.onRemoved?.addListener((tabId) => {
      pruneClosedTab(tabId).catch(() => {
        return;
      });
    });
    pruneSessionRulesForClosedTabs().catch(() => {
      return;
    });
  } catch {}
}

// extension/src/background/capabilities/screenshot-cors.ts
function buildScreenshotCorsRule(tabIds) {
  return {
    id: SCREENSHOT_CORS_RULE_ID,
    priority: 10,
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { header: "access-control-allow-origin", operation: "set", value: "*" },
        { header: "access-control-allow-credentials", operation: "remove" },
        { header: "cross-origin-resource-policy", operation: "set", value: "cross-origin" }
      ]
    },
    condition: {
      tabIds,
      resourceTypes: [
        "image",
        "font",
        "media",
        "stylesheet",
        "xmlhttprequest"
      ]
    }
  };
}
function setMembership(tabId, member) {
  return withSessionRules(async () => {
    const dnr = chrome.declarativeNetRequest;
    const rules = typeof dnr.getSessionRules === "function" ? await dnr.getSessionRules() : [];
    const current = rules.find((rule) => rule.id === SCREENSHOT_CORS_RULE_ID)?.condition?.tabIds ?? [];
    if (current.includes(tabId) === member)
      return;
    const next = member ? [...current, tabId] : current.filter((id) => id !== tabId);
    await dnr.updateSessionRules({
      removeRuleIds: [SCREENSHOT_CORS_RULE_ID],
      addRules: next.length ? [buildScreenshotCorsRule(next)] : []
    });
  });
}
var corsRuleRefs = new Map;
async function installScreenshotCorsRule(tabId) {
  if (!tabScopedSessionRulesSupported())
    return;
  let entry = corsRuleRefs.get(tabId);
  if (entry)
    entry.count++;
  else
    corsRuleRefs.set(tabId, entry = { count: 1, ready: setMembership(tabId, true) });
  try {
    await entry.ready;
  } catch (err) {
    if (--entry.count <= 0 && corsRuleRefs.get(tabId) === entry)
      corsRuleRefs.delete(tabId);
    throw err;
  }
}
async function uninstallScreenshotCorsRule(tabId) {
  if (!tabScopedSessionRulesSupported())
    return;
  const entry = corsRuleRefs.get(tabId);
  if (!entry)
    return;
  if (--entry.count > 0)
    return;
  corsRuleRefs.delete(tabId);
  try {
    await setMembership(tabId, false);
  } catch {}
}

// extension/src/background/capabilities/screenshot.ts
var CAPTURE_TIMEOUT_MS = 5000;
var DOM_RENDER_TIMEOUT_MS = 30000;
var VISIBILITY_HINT = "Chrome/Brave window may not be visible — bring it to the front and retry, or pass --tab <id> of a tab in a visible window.";

class CaptureTimeoutError extends Error {
  operation;
  timeoutMs;
  constructor(operation, timeoutMs) {
    super(`${operation} timed out after ${timeoutMs}ms`);
    this.name = "CaptureTimeoutError";
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}
function withCaptureTimeout(operation, p, ms = CAPTURE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CaptureTimeoutError(operation, ms)), ms);
    p.then((val) => {
      clearTimeout(timer);
      resolve(val);
    }, (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
var CAPTURE_VISIBLE_TAB_INTERVAL_MS = 550;
var BORROW_LEAD_MS = 150;
var QUOTA_ERROR = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/;
var nextCaptureTurn = 0;
var lastCaptureCall = Number.NEGATIVE_INFINITY;
var captureCallChain = Promise.resolve();
function sleepUntil(time) {
  const ms = time - performance.now();
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
function waitForCaptureTurn() {
  const turn = Math.max(performance.now(), nextCaptureTurn);
  nextCaptureTurn = turn + CAPTURE_VISIBLE_TAB_INTERVAL_MS;
  return sleepUntil(turn - BORROW_LEAD_MS);
}
function paceCaptureCall(beforeCall) {
  const turn = captureCallChain.then(async () => {
    await sleepUntil(lastCaptureCall + CAPTURE_VISIBLE_TAB_INTERVAL_MS);
    await beforeCall?.();
    lastCaptureCall = performance.now();
  });
  captureCallChain = turn.catch(() => {
    return;
  });
  return turn;
}
async function assertTargetActive(tabId, windowId) {
  const [active] = await chrome.tabs.query({ active: true, windowId });
  if (active?.id !== tabId) {
    throw new Error(`tab ${tabId} is no longer the active tab of window ${windowId} (active is ${active?.id ?? "none"}); refusing to capture a different page.`);
  }
}
async function captureVisibleTabPaced(tabId, windowId, options, operation) {
  const check = () => assertTargetActive(tabId, windowId);
  await paceCaptureCall(check);
  try {
    return await withCaptureTimeout(operation, chrome.tabs.captureVisibleTab(windowId, options));
  } catch (err) {
    if (!QUOTA_ERROR.test(err?.message ?? ""))
      throw err;
    await paceCaptureCall(check);
    return await withCaptureTimeout(operation, chrome.tabs.captureVisibleTab(windowId, options));
  }
}
async function tabVisibilityState(tabId) {
  try {
    const read = chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState }).then((results) => results?.[0]?.result, () => {
      return;
    });
    return await Promise.race([read, new Promise((resolve) => setTimeout(() => resolve(undefined), 1000))]);
  } catch {
    return;
  }
}
function mimeTypeForFormat(format) {
  if (format === "webp")
    return "image/webp";
  if (format === "png")
    return "image/png";
  return "image/jpeg";
}
var captureQueueByWindow = new Map;
async function withCaptureVisibleTabFocus(tabId, windowId, fn) {
  const tail = captureQueueByWindow.get(windowId) ?? Promise.resolve();
  const run = tail.catch(() => {
    return;
  }).then(() => borrowFocusAndCapture(tabId, windowId, fn));
  captureQueueByWindow.set(windowId, run);
  try {
    return await run;
  } finally {
    if (captureQueueByWindow.get(windowId) === run)
      captureQueueByWindow.delete(windowId);
  }
}
async function borrowFocusAndCapture(tabId, windowId, fn) {
  const [priorActive] = await chrome.tabs.query({ active: true, windowId });
  const targetAlreadyActive = priorActive?.id === tabId;
  if (!targetAlreadyActive) {
    try {
      await chrome.tabs.update(tabId, { active: true });
    } catch (err) {
      throw new Error(`could not activate tab ${tabId} for capture: ${err.message}. captureVisibleTab reads the window's active tab, so capturing anyway would return a different page; retry, or pass --tab <id> of a tab that can be activated.`);
    }
    const [nowActive] = await chrome.tabs.query({ active: true, windowId });
    if (nowActive?.id !== tabId) {
      throw new Error(`tab ${tabId} did not become the active tab of window ${windowId} (active is ${nowActive?.id ?? "none"}); refusing to capture a different page.`);
    }
  }
  try {
    return await fn();
  } finally {
    if (!targetAlreadyActive && typeof priorActive?.id === "number" && priorActive.id !== tabId) {
      await chrome.tabs.update(priorActive.id, { active: true }).catch(() => {
        return;
      });
    }
  }
}
async function stitchStripsInWorker(strips, totalWidth, totalHeight, format, quality, scale = 1) {
  try {
    const outWidth = Math.max(1, Math.round(totalWidth * scale));
    const outHeight = Math.max(1, Math.round(totalHeight * scale));
    const canvas = new OffscreenCanvas(outWidth, outHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx)
      return null;
    for (const strip of strips) {
      const res = await fetch(strip.dataUrl);
      const blob = await res.blob();
      const bmp = await createImageBitmap(blob);
      const dx = 0;
      const dy = Math.round(strip.y * scale);
      const dw = Math.round(bmp.width * scale);
      const dh = Math.round(bmp.height * scale);
      ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, dx, dy, dw, dh);
      bmp.close?.();
    }
    const mime = mimeTypeForFormat(format);
    const outBlob = await canvas.convertToBlob({ type: mime, quality });
    const buf = await outBlob.arrayBuffer();
    let binary = "";
    const bytes = new Uint8Array(buf);
    const chunk = 32768;
    for (let i = 0;i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    const b64 = btoa(binary);
    return `data:${mime};base64,${b64}`;
  } catch (err) {
    console.error("[stitchStripsInWorker] failed:", err);
    return null;
  }
}
function resolveDomMode(action) {
  if (typeof action.selector === "string")
    return "selector";
  if (action.element !== undefined || typeof action.ref === "string")
    return "element";
  if (action.region || action.clip)
    return "region";
  return "full";
}
async function reencodeAsWebP(dataUrl, qualityPct) {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const bmp = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext("2d");
    if (!ctx)
      throw new Error("OffscreenCanvas 2d context unavailable");
    ctx.drawImage(bmp, 0, 0);
    const out = await canvas.convertToBlob({ type: "image/webp", quality: Math.max(0, Math.min(1, qualityPct / 100)) });
    const buf = await out.arrayBuffer();
    let binary = "";
    const bytes = new Uint8Array(buf);
    for (let i = 0;i < bytes.length; i += 32768) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return `data:image/webp;base64,${btoa(binary)}`;
  } finally {
    bmp.close?.();
  }
}
async function handleDomRenderScreenshot(action, tabId) {
  const mode = resolveDomMode(action);
  const requestedFormat = action.format === "webp" ? "webp" : action.format === "jpeg" ? "jpeg" : "png";
  const renderFormat = requestedFormat === "webp" ? "png" : requestedFormat;
  const quality = typeof action.quality === "number" ? action.quality : 92;
  const webpQuality = typeof action.quality === "number" ? action.quality : 85;
  const scale = typeof action.scale === "number" ? action.scale : undefined;
  const targetMaxLongEdge = typeof action.target_max_long_edge === "number" ? action.target_max_long_edge : undefined;
  const region = action.region || action.clip;
  const targetTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!targetTab) {
    return { success: false, error: `tab ${tabId} not found` };
  }
  const renderWindow = await chrome.windows.get(targetTab.windowId, { populate: false }).catch(() => null);
  if (renderWindow && renderWindow.state === "minimized") {
    return {
      success: false,
      error: `window ${targetTab.windowId} is minimized — DOM-render requires the window to be non-minimized`,
      data: { hint: VISIBILITY_HINT, layer: "preflight", windowState: renderWindow.state }
    };
  }
  await installScreenshotCorsRule(tabId);
  try {
    const dsAction = { type: "dom_screenshot", mode, format: renderFormat, quality };
    if (action.ref !== undefined)
      dsAction.ref = action.ref;
    if (action.element !== undefined)
      dsAction.index = action.element;
    if (action.selector !== undefined)
      dsAction.selector = action.selector;
    if (region)
      dsAction.region = region;
    if (scale !== undefined)
      dsAction.scale = scale;
    if (targetMaxLongEdge !== undefined)
      dsAction.target_max_long_edge = targetMaxLongEdge;
    let renderResult;
    try {
      renderResult = await withCaptureTimeout("dom-render", sendToContentScript(tabId, dsAction), DOM_RENDER_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof CaptureTimeoutError) {
        return {
          success: false,
          error: `DOM-render timed out after ${DOM_RENDER_TIMEOUT_MS}ms — the content script did not return image data. The render stalled (e.g. a resource never settled); retry, or use --pixel for a compositor capture.`,
          data: { layer: "dom-render-timeout" }
        };
      }
      throw err;
    }
    if (!renderResult || !renderResult.success || !renderResult.data) {
      return { success: false, error: renderResult?.error || "dom render returned no data", fallbackEligible: true };
    }
    let dataUrl = renderResult.data.dataUrl;
    const width = renderResult.data.width;
    const height = renderResult.data.height;
    let outputFormat = renderResult.data.format;
    if (requestedFormat === "webp") {
      try {
        dataUrl = await withCaptureTimeout("webp-reencode", reencodeAsWebP(dataUrl, webpQuality), DOM_RENDER_TIMEOUT_MS);
        outputFormat = "webp";
      } catch (err) {
        if (err instanceof CaptureTimeoutError) {
          return { success: false, error: `webp re-encode timed out after ${DOM_RENDER_TIMEOUT_MS}ms — the rendered page was too large to re-encode in time` };
        }
        return { success: false, error: `webp re-encode failed: ${err.message}` };
      }
    }
    const sizeBytes = Math.round((dataUrl.length - dataUrl.indexOf(",") - 1) * 0.75);
    if (action.save) {
      return { success: true, data: { dataUrl, format: outputFormat, size: sizeBytes, width, height, mode, save: true } };
    }
    return { success: true, data: { dataUrl, format: outputFormat, size: sizeBytes, width, height, mode } };
  } finally {
    await uninstallScreenshotCorsRule(tabId);
  }
}
async function handleScreenshotBackground(action, tabId) {
  const format = action.format === "png" ? "image/png" : "image/jpeg";
  const quality = (action.quality || 50) / 100;
  try {
    const streamId = await withCaptureTimeout("tabCapture.getMediaStreamId", chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }));
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"]
    });
    if (contexts.length === 0) {
      await withCaptureTimeout("offscreen.createDocument", chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["USER_MEDIA"],
        justification: "Background tab screenshot via tabCapture"
      }));
    }
    await withCaptureTimeout("offscreen.capture_start", new Promise((resolve) => {
      chrome.runtime.sendMessage({ target: "offscreen", type: "capture_start", streamId }, () => resolve());
    }));
    await new Promise((r) => setTimeout(r, 300));
    const frameResult = await withCaptureTimeout("offscreen.capture_frame", sendToOffscreen({ type: "capture_frame", format, quality }));
    await withCaptureTimeout("offscreen.capture_stop", sendToOffscreen({ type: "capture_stop" })).catch(() => {
      return;
    });
    if (!frameResult.success)
      return { success: false, error: frameResult.error || "capture frame failed" };
    const dataUrl = frameResult.data;
    const sizeBytes = Math.round((dataUrl.length - dataUrl.indexOf(",") - 1) * 0.75);
    return { success: true, data: { dataUrl, format: action.format || "jpeg", size: sizeBytes, method: "tabCapture" } };
  } catch (err) {
    if (err instanceof CaptureTimeoutError) {
      return {
        success: false,
        error: `tabCapture timed out at ${err.operation} (${err.timeoutMs}ms)`,
        data: { hint: VISIBILITY_HINT, layer: "tabCapture", timedOutAt: err.operation }
      };
    }
    return { success: false, error: `tabCapture failed: ${err.message}` };
  }
}
async function handlePixelScreenshot(action, tabId) {
  const requestedFormat = action.format === "webp" ? "webp" : action.format === "png" ? "png" : "jpeg";
  const captureFormat = requestedFormat === "webp" ? "png" : requestedFormat;
  const quality = action.quality || 50;
  const targetMaxLongEdge = typeof action.target_max_long_edge === "number" ? action.target_max_long_edge : undefined;
  const namesElement = action.element !== undefined || typeof action.ref === "string" || typeof action.selector === "string";
  if (action.region !== undefined) {
    return { success: false, error: "--pixel cannot crop to --region; drop --pixel (the default screenshot crops regions)" };
  }
  if (namesElement && action.full) {
    return { success: false, error: "--pixel --full cannot crop to an element; drop --full to crop the element's on-screen part, or drop --pixel" };
  }
  if (namesElement && action.frameId !== undefined) {
    return { success: false, error: "--pixel cannot crop to an element inside a frame" };
  }
  if (action.full) {
    const dims = await sendToContentScript(tabId, { type: "get_page_dimensions" });
    if (!dims.success || !dims.data)
      return { success: false, error: "failed to get page dimensions" };
    const { scrollHeight, viewportHeight, viewportWidth, scrollY: origScrollY, devicePixelRatio } = dims.data;
    const stripCount = Math.ceil(scrollHeight / viewportHeight);
    const strips = [];
    const fullTab = await chrome.tabs.get(tabId).catch(() => null);
    if (!fullTab)
      return { success: false, error: `tab ${tabId} not found`, data: { hint: VISIBILITY_HINT } };
    const fullWindow = await chrome.windows.get(fullTab.windowId, { populate: false }).catch(() => null);
    if (fullWindow && fullWindow.state === "minimized") {
      return {
        success: false,
        error: `window ${fullTab.windowId} is minimized — captureVisibleTab cannot capture minimized windows`,
        data: { hint: VISIBILITY_HINT, layer: "preflight", windowState: fullWindow.state }
      };
    }
    const stripCaptureOutcome = await withCaptureVisibleTabFocus(tabId, fullTab.windowId, async () => {
      for (let i = 0;i < stripCount; i++) {
        const scrollTo = i * viewportHeight;
        await sendToContentScript(tabId, { type: "scroll_absolute", y: scrollTo });
        await new Promise((r) => setTimeout(r, 150));
        let stripUrl;
        try {
          stripUrl = await captureVisibleTabPaced(tabId, fullTab.windowId, { format: captureFormat, quality }, `captureVisibleTab(strip ${i + 1}/${stripCount})`);
        } catch (err) {
          await sendToContentScript(tabId, { type: "scroll_absolute", y: origScrollY }).catch(() => {
            return;
          });
          if (err instanceof CaptureTimeoutError) {
            return {
              ok: false,
              error: {
                success: false,
                error: `full-page screenshot failed: ${err.operation} timed out after ${err.timeoutMs}ms`,
                data: { hint: VISIBILITY_HINT, layer: "captureVisibleTab", strip: i + 1, totalStrips: stripCount, timedOutAt: err.operation }
              }
            };
          }
          return {
            ok: false,
            error: { success: false, error: `captureVisibleTab failed on strip ${i + 1}/${stripCount}: ${err.message}` }
          };
        }
        strips.push({ dataUrl: stripUrl, y: Math.round(scrollTo * devicePixelRatio) });
        if (i < stripCount - 1)
          await new Promise((r) => setTimeout(r, 1100));
      }
      await sendToContentScript(tabId, { type: "scroll_absolute", y: origScrollY }).catch(() => {
        return;
      });
      return { ok: true };
    });
    if (!stripCaptureOutcome.ok)
      return stripCaptureOutcome.error;
    const naturalWidth = Math.round(viewportWidth * devicePixelRatio);
    const naturalHeight = Math.round(scrollHeight * devicePixelRatio);
    let stitchScale = 1;
    if (targetMaxLongEdge !== undefined && targetMaxLongEdge > 0) {
      const longEdge = Math.max(naturalWidth, naturalHeight);
      if (longEdge > targetMaxLongEdge)
        stitchScale = targetMaxLongEdge / longEdge;
    }
    const stitchQuality = requestedFormat === "webp" ? (typeof action.quality === "number" ? action.quality : 85) / 100 : quality / 100;
    const stitchedUrl = await stitchStripsInWorker(strips, naturalWidth, naturalHeight, requestedFormat, stitchQuality, stitchScale);
    if (!stitchedUrl)
      return { success: false, error: "stitch failed (could not render strips into OffscreenCanvas)" };
    const stitchedSize = Math.round((stitchedUrl.length - stitchedUrl.indexOf(",") - 1) * 0.75);
    if (action.save) {
      return { success: true, data: { dataUrl: stitchedUrl, format: requestedFormat, size: stitchedSize, save: true, strips: stripCount } };
    }
    return { success: true, data: { dataUrl: stitchedUrl, format: requestedFormat, size: stitchedSize, strips: stripCount } };
  }
  const targetTab = await chrome.tabs.get(tabId).catch(() => null);
  if (!targetTab) {
    return { success: false, error: `tab ${tabId} not found`, data: { hint: VISIBILITY_HINT } };
  }
  const targetWindow = await chrome.windows.get(targetTab.windowId, { populate: false }).catch(() => null);
  if (targetWindow && targetWindow.state === "minimized") {
    return {
      success: false,
      error: `window ${targetTab.windowId} is minimized — captureVisibleTab cannot capture minimized windows`,
      data: { hint: VISIBILITY_HINT, layer: "preflight", windowState: targetWindow.state }
    };
  }
  let clip = action.clip;
  let viewport;
  let partialElement = false;
  if (!clip && (action.element !== undefined || typeof action.ref === "string" || typeof action.selector === "string")) {
    const elemResult = await sendToContentScript(tabId, {
      type: "rect",
      index: action.element,
      ref: action.ref,
      selector: action.selector
    });
    if (!elemResult.success || !elemResult.data) {
      return { success: false, error: `element not found for the pixel crop: ${elemResult.error ?? "no rect"}` };
    }
    const dims = await sendToContentScript(tabId, { type: "get_page_dimensions" });
    if (!dims.success || !dims.data?.viewportWidth || !dims.data.viewportHeight) {
      return { success: false, error: "could not read the page's viewport size for the pixel crop" };
    }
    const r = elemResult.data;
    const vw = dims.data.viewportWidth, vh = dims.data.viewportHeight;
    const left = Math.max(0, r.left), top = Math.max(0, r.top);
    const right = Math.min(vw, r.left + r.width), bottom = Math.min(vh, r.top + r.height);
    if (right - left < 1 || bottom - top < 1) {
      return { success: false, error: "the element has no visible area on screen, and --pixel captures only what is on screen; scroll it into view first, or drop --pixel (the default screenshot captures off-screen elements)" };
    }
    clip = { x: left, y: top, width: right - left, height: bottom - top };
    partialElement = right - left < r.width || bottom - top < r.height;
    viewport = { width: vw, height: vh };
  }
  let dataUrl;
  let visibilityState;
  let fallbackNote;
  try {
    await waitForCaptureTurn();
    dataUrl = await withCaptureVisibleTabFocus(tabId, targetTab.windowId, async () => {
      try {
        return await captureVisibleTabPaced(tabId, targetTab.windowId, { format: captureFormat, quality }, "captureVisibleTab");
      } catch (err) {
        visibilityState = await tabVisibilityState(tabId);
        throw err;
      }
    });
  } catch (err) {
    if (err instanceof CaptureTimeoutError) {
      return {
        success: false,
        error: `captureVisibleTab timed out after ${err.timeoutMs}ms`,
        data: { hint: VISIBILITY_HINT, layer: "captureVisibleTab", timedOutAt: err.operation, visibilityState }
      };
    }
    const captureError = err?.message || String(err);
    const fallback = await handleScreenshotBackground({ type: "screenshot_background", format: action.format, quality: action.quality }, tabId);
    const fallbackUrl = fallback.data?.dataUrl;
    if (!fallback.success || !fallbackUrl) {
      const fallbackError = (fallback.error ?? "unknown error").replace(/^tabCapture failed: /, "");
      return {
        success: false,
        error: `captureVisibleTab failed: ${captureError} (the tabCapture fallback also failed: ${fallbackError})`,
        data: { hint: VISIBILITY_HINT, layer: "captureVisibleTab", visibilityState, fallbackError }
      };
    }
    dataUrl = fallbackUrl;
    fallbackNote = "tabCapture (captureVisibleTab failed)";
  }
  const done = (data) => ({ success: true, data: fallbackNote ? { ...data, method: "tabCapture", fallback: fallbackNote } : data });
  if (clip) {
    const cropResult = await sendToOffscreen({ type: "crop", dataUrl, clip, viewport });
    if (!cropResult.success)
      return { success: false, error: cropResult.error };
    dataUrl = cropResult.data;
  }
  const transformed = await transformPixelDataUrl(dataUrl, requestedFormat, action.quality, targetMaxLongEdge);
  if (!transformed.success)
    return { success: false, error: transformed.error || "post-capture transform failed" };
  const finalUrl = transformed.dataUrl;
  const finalSize = Math.round((finalUrl.length - finalUrl.indexOf(",") - 1) * 0.75);
  if (action.save) {
    return done({ dataUrl: finalUrl, format: requestedFormat, size: finalSize, save: true, ...partialElement ? { partial: true } : {} });
  }
  if (clip) {
    return done({ dataUrl: finalUrl, format: requestedFormat, size: finalSize, clip, ...partialElement ? { partial: true } : {} });
  }
  if (requestedFormat === "png" && finalSize > 800 * 1024) {
    return done({ dataUrl: finalUrl, format: requestedFormat, size: finalSize, warning: "PNG exceeds 800KB — consider using JPEG or WebP for smaller responses" });
  }
  return done({ dataUrl: finalUrl, format: requestedFormat, size: finalSize });
}
async function transformPixelDataUrl(dataUrl, requestedFormat, quality, targetMaxLongEdge) {
  const currentMime = dataUrl.startsWith("data:image/webp") ? "webp" : dataUrl.startsWith("data:image/png") ? "png" : "jpeg";
  const formatChange = currentMime !== requestedFormat;
  const needsDownsample = targetMaxLongEdge !== undefined && targetMaxLongEdge > 0;
  if (!formatChange && !needsDownsample) {
    return { success: true, dataUrl };
  }
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    try {
      let scale = 1;
      if (needsDownsample) {
        const longEdge = Math.max(bmp.width, bmp.height);
        if (longEdge > targetMaxLongEdge)
          scale = targetMaxLongEdge / longEdge;
      }
      const outWidth = Math.max(1, Math.round(bmp.width * scale));
      const outHeight = Math.max(1, Math.round(bmp.height * scale));
      const canvas = new OffscreenCanvas(outWidth, outHeight);
      const ctx = canvas.getContext("2d");
      if (!ctx)
        return { success: false, error: "OffscreenCanvas 2d context unavailable" };
      ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, 0, 0, outWidth, outHeight);
      const mime = mimeTypeForFormat(requestedFormat);
      const encodeQuality = requestedFormat === "webp" ? Math.max(0, Math.min(1, (typeof quality === "number" ? quality : 85) / 100)) : Math.max(0, Math.min(1, (typeof quality === "number" ? quality : 50) / 100));
      const outBlob = await canvas.convertToBlob({ type: mime, quality: encodeQuality });
      const buf = await outBlob.arrayBuffer();
      let binary = "";
      const bytes = new Uint8Array(buf);
      for (let i = 0;i < bytes.length; i += 32768) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      }
      return { success: true, dataUrl: `data:${mime};base64,${btoa(binary)}` };
    } finally {
      bmp.close?.();
    }
  } catch (err) {
    return { success: false, error: `transform failed: ${err.message}` };
  }
}
async function handleOcr(action, tabId) {
  const shot = { type: "screenshot", format: "png", save: false };
  for (const k of ["selector", "element", "ref", "region", "clip", "scale", "target_max_long_edge"]) {
    if (action[k] !== undefined)
      shot[k] = action[k];
  }
  const rendered = await handleDomRenderScreenshot(shot, tabId);
  if (!rendered.success)
    return rendered;
  const dataUrl = rendered.data?.dataUrl;
  if (!dataUrl)
    return { success: false, error: "capture for OCR produced no image" };
  const ocr = await sendToOffscreen({ type: "ocr", dataUrl });
  if (!ocr.success)
    return { success: false, error: ocr.error || "OCR failed" };
  return {
    success: true,
    data: {
      text: (ocr.data?.text || "").trim(),
      source: ocr.data?.source || "tesseract",
      confidence: ocr.data?.confidence ?? null,
      width: rendered.data?.width,
      height: rendered.data?.height
    }
  };
}
function planPixelFallback(action, domResult) {
  if (action.no_fallback === true)
    return null;
  const isWholePageCapture = !(action.region || action.clip || action.selector || action.element !== undefined || action.ref !== undefined);
  if (!domResult.fallbackEligible || !isWholePageCapture)
    return null;
  const droppedOpts = [];
  if (action.scale !== undefined)
    droppedOpts.push("--scale");
  const pixelAction = {
    type: "screenshot",
    pixel: true,
    full: true
  };
  pixelAction.format = action.format !== undefined ? action.format : "png";
  pixelAction.quality = action.quality !== undefined ? action.quality : 92;
  if (action.target_max_long_edge !== undefined)
    pixelAction.target_max_long_edge = action.target_max_long_edge;
  if (action.save !== undefined)
    pixelAction.save = action.save;
  const sideEffects = "borrowed tab focus + scrolled page (both restored; --no-fallback to forbid)";
  const note = droppedOpts.length ? `dom-render (${domResult.error}) → pixel [dropped: ${droppedOpts.join(", ")}] — ${sideEffects}` : `dom-render (${domResult.error}) → pixel — ${sideEffects}`;
  return { pixelAction, note };
}
async function handleScreenshotActions(action, tabId) {
  switch (action.type) {
    case "screenshot_background":
      return handleScreenshotBackground(action, tabId);
    case "ocr":
      return handleOcr(action, tabId);
    case "page_capture": {
      const mhtml = await chrome.pageCapture.saveAsMHTML({ tabId });
      const text = await mhtml.text();
      return { success: true, data: { size: text.length, preview: text.slice(0, 500) } };
    }
    case "screenshot": {
      if (action.pixel === true) {
        return handlePixelScreenshot(action, tabId);
      }
      const domResult = await handleDomRenderScreenshot(action, tabId);
      if (domResult.success)
        return domResult;
      const plan = planPixelFallback(action, domResult);
      if (!plan)
        return domResult;
      const pixelResult = await handlePixelScreenshot(plan.pixelAction, tabId);
      if (pixelResult.success && pixelResult.data) {
        pixelResult.data.fallback = plan.note;
        return pixelResult;
      }
      return { success: false, error: `${domResult.error} (pixel fallback also failed: ${pixelResult.error})` };
    }
  }
  return { success: false, error: `unknown screenshot action: ${action.type}` };
}

// extension/src/background/capabilities/passkey.ts
var ARMED_KEY = "passkeyArmed";
var RELEASE_ALARM = "passkeyRelease";
var proxy = () => chrome.webAuthenticationProxy;
async function release() {
  await chrome.storage.session.remove(ARMED_KEY);
  await chrome.alarms.clear(RELEASE_ALARM);
  await proxy()?.detach().catch(() => {
    return;
  });
}
async function attach(token, ms) {
  await release();
  const until = Date.now() + ms;
  await chrome.storage.session.set({ [ARMED_KEY]: { token, until } });
  await chrome.alarms.create(RELEASE_ALARM, { when: until });
  const error = await proxy().attach();
  if (error)
    await release();
  return error || undefined;
}
async function complete(kind, requestId, reply) {
  if (kind === "create")
    await proxy().completeCreateRequest({ requestId, ...reply });
  else
    await proxy().completeGetRequest({ requestId, ...reply });
}
async function notShowing(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.active && (await chrome.windows.get(tab.windowId)).state !== "minimized") {
    if (await tabVisibilityState(tabId) !== "hidden")
      return;
    return "Chrome refuses to create a passkey in a window that other windows cover completely. A part of it has to be visible on the screen";
  }
  return `Chrome refuses to create a passkey in a tab that is not showing. Give it its own background window first: interceptor window new --tab ${tabId}`;
}
async function handlePasskeyActions(action, tabId) {
  if (!proxy())
    return { success: false, error: "passkeys need a Chromium browser with the current Interceptor extension; Safari has no way for an extension to answer passkey requests" };
  try {
    switch (action.type) {
      case "passkey_check": {
        const error = action.create === true ? await notShowing(tabId) : undefined;
        return error ? { success: false, error } : { success: true };
      }
      case "passkey_attach": {
        const error = await attach(action.token, action.ms);
        return error ? { success: false, error: `the browser would not hand over passkey requests: ${error}` } : { success: true };
      }
      case "passkey_reply":
        try {
          await complete(action.kind, action.requestId, action.reply);
        } finally {
          if (action.done === true)
            await release();
        }
        return { success: true };
      case "passkey_detach":
        await release();
        return { success: true };
    }
  } catch (err) {
    return { success: false, error: `passkey: ${err.message}` };
  }
  return { success: false, error: `unknown passkey action: ${action.type}` };
}

// shared/browser-os-input.ts
function unavailableOsInput(reason) {
  return Object.fromEntries(["click", "key", "type", "move"].map((key) => [key, { available: false, foreground: false, background: false, reason }]));
}
function osInputSupport(value) {
  const result = unavailableOsInput("The daemon did not report qualified OS input support; install the matching current package");
  if (!value || typeof value !== "object")
    return result;
  for (const key of ["click", "key", "type", "move"]) {
    const op = value[key];
    if (op && typeof op.available === "boolean" && typeof op.foreground === "boolean" && typeof op.background === "boolean") {
      result[key] = op.available && (op.foreground || op.background) ? { available: true, foreground: op.foreground, background: op.background, ...typeof op.reason === "string" && op.reason ? { reason: op.reason } : {} } : { available: false, foreground: false, background: false, reason: typeof op.reason === "string" && op.reason ? op.reason : "No qualified input route" };
    }
  }
  return result;
}
function darwinOsInputSupport(foreground, background) {
  const result = unavailableOsInput("OS input permission is unavailable; check macos trust without prompting");
  for (const key of ["click", "key", "type"]) {
    if (foreground || background)
      result[key] = { available: true, foreground, background };
  }
  if (foreground)
    result.move = { available: true, foreground: true, background: false };
  return result;
}

// extension/src/background/os-input-support.ts
async function extensionOsInputSupport(value) {
  if (value !== undefined)
    return osInputSupport(value);
  const platform = await chrome.runtime.getPlatformInfo?.().catch(() => {
    return;
  });
  if (platform?.os !== "mac")
    return unavailableOsInput("The installed daemon predates native browser input; install the matching current Full package");
  const support = darwinOsInputSupport(true, false);
  for (const operation of Object.values(support))
    operation.reason = "Legacy macOS daemon; per-operation support was not reported";
  return support;
}

// extension/src/background/network-capture.ts
var networkCaptureConfigs = new Map;
var networkCaptureLogs = new Map;
var pendingNetworkEntries = new Map;
var networkOverrideConfigs = new Map;
var fetchInterceptionEnabled = new Set;
function getNetworkLogs(tabId) {
  const logs = networkCaptureLogs.get(tabId);
  if (logs)
    return logs;
  const next = [];
  networkCaptureLogs.set(tabId, next);
  return next;
}
function clearNetworkLogs(tabId) {
  networkCaptureLogs.set(tabId, []);
  for (const key of Array.from(pendingNetworkEntries.keys())) {
    if (key.startsWith(`${tabId}:`))
      pendingNetworkEntries.delete(key);
  }
}
async function ensureDebuggerSession(tabId) {
  if (debuggerAttached.has(tabId))
    return;
  await chrome.debugger.attach({ tabId }, "1.3");
  debuggerAttached.add(tabId);
}
async function refreshFetchInterception(tabId) {
  const hasOverrides = (networkOverrideConfigs.get(tabId)?.length || 0) > 0;
  await ensureDebuggerSession(tabId);
  if (hasOverrides && !fetchInterceptionEnabled.has(tabId)) {
    await chrome.debugger.sendCommand({ tabId }, "Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }]
    });
    fetchInterceptionEnabled.add(tabId);
    return;
  }
  if (!hasOverrides && fetchInterceptionEnabled.has(tabId)) {
    try {
      await chrome.debugger.sendCommand({ tabId }, "Fetch.disable");
    } catch {}
    fetchInterceptionEnabled.delete(tabId);
  }
}
async function enableNetworkCapture(tabId, patterns) {
  await ensureDebuggerSession(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Network.enable", {
    maxTotalBufferSize: 1e7,
    maxResourceBufferSize: 2000000
  });
  networkCaptureConfigs.set(tabId, { enabled: true, patterns, startedAt: Date.now() });
  clearNetworkLogs(tabId);
}
async function disableNetworkCapture(tabId) {
  networkCaptureConfigs.set(tabId, {
    enabled: false,
    patterns: networkCaptureConfigs.get(tabId)?.patterns || [],
    startedAt: networkCaptureConfigs.get(tabId)?.startedAt || Date.now()
  });
  try {
    await chrome.debugger.sendCommand({ tabId }, "Network.disable");
  } catch {}
}

// extension/src/background/cdp.ts
var debuggerAttached = new Set;
async function cdpCommand(tabId, method, params) {
  const target = { tabId };
  const isAttached = debuggerAttached.has(tabId);
  if (!isAttached) {
    await chrome.debugger.attach(target, "1.3");
    debuggerAttached.add(tabId);
  }
  try {
    const result = await chrome.debugger.sendCommand(target, method, params);
    return result;
  } finally {
    if (!isAttached) {
      try {
        await chrome.debugger.detach(target);
        debuggerAttached.delete(tabId);
      } catch {}
    }
  }
}
async function cdpAttachActDetach(tabId, method, params) {
  try {
    const result = await cdpCommand(tabId, method, params);
    return { success: true, data: result };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// extension/src/background/capabilities/windows.ts
var WINDOW_OP_TIMEOUT_MS = 8000;
var WINDOW_CLOSE_PREP_TIMEOUT_MS = 3000;

class WindowOperationTimeoutError extends Error {
  operation;
  timeoutMs;
  constructor(operation, timeoutMs) {
    super(`${operation} timed out after ${timeoutMs}ms (service worker may be wedged)`);
    this.operation = operation;
    this.timeoutMs = timeoutMs;
    this.name = "WindowOperationTimeoutError";
  }
}
function withWindowTimeout(op, p, ms = WINDOW_OP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new WindowOperationTimeoutError(op, ms)), ms);
    p.then((value) => {
      clearTimeout(timer);
      resolve(value);
    }, (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
function windowIdFromAction(action) {
  return typeof action.windowId === "number" && Number.isFinite(action.windowId) ? action.windowId : undefined;
}
function windowUpdateInfoFromAction(action) {
  const info = {};
  if (typeof action.width === "number")
    info.width = action.width;
  if (typeof action.height === "number")
    info.height = action.height;
  if (typeof action.left === "number")
    info.left = action.left;
  if (typeof action.top === "number")
    info.top = action.top;
  if (typeof action.state === "string")
    info.state = action.state;
  return info;
}
async function detachTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const win = await chrome.windows.get(tab.windowId);
  await hydrateNamedGroups();
  const group = hasTabGroupApi() && tab.groupId > -1 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
  const home = {
    windowId: tab.windowId,
    index: tab.index,
    active: tab.active,
    groupId: tab.groupId,
    group: labelForGroupId(tab.groupId),
    color: group?.color,
    managed: await isTabInInterceptorGroup(tabId)
  };
  await withWindowTimeout("os_detach", chrome.windows.create({ tabId, focused: false, width: win.width, height: win.height }));
  return home;
}
async function returnTab(tabId, home) {
  const homeWindow = await chrome.windows.get(home.windowId).catch(() => null);
  const moved = homeWindow ? await chrome.tabs.move(tabId, { windowId: home.windowId, index: home.index }).then(() => null, (err) => err) : null;
  if (home.group)
    await addTabToNamedGroup(tabId, home.group, home.color);
  else if (home.managed)
    await addTabToInterceptorGroup(tabId);
  else if (home.groupId !== -1)
    await chrome.tabs.group({ tabIds: [tabId], groupId: home.groupId }).catch(() => {});
  if (moved)
    throw moved;
  if (homeWindow && home.active)
    await chrome.tabs.update(tabId, { active: true });
}
async function adoptsMovedTab(moveTabId, group) {
  if (typeof moveTabId !== "number")
    return true;
  const tab = await chrome.tabs.get(moveTabId).catch(() => null);
  if (!tab)
    return false;
  await readoptNamedGroups();
  return typeof group === "string" ? labelForGroupId(tab.groupId) === group : isTabInInterceptorGroup(moveTabId);
}
async function handleWindowActions(action, _tabId) {
  try {
    switch (action.type) {
      case "window_create": {
        const adopts = await adoptsMovedTab(action.moveTabId, action.group);
        const win = await withWindowTimeout("window_create", chrome.windows.create({
          tabId: action.moveTabId,
          url: action.url,
          type: action.windowType || "normal",
          width: action.width,
          height: action.height,
          left: action.left,
          top: action.top,
          incognito: !!action.incognito,
          focused: action.focused === true
        }));
        if (!win)
          return { success: false, error: "window creation returned no window" };
        const firstTab = win.tabs?.[0];
        let groupId;
        let groupWarning;
        if (firstTab?.id && !action.incognito && adopts) {
          const group = typeof action.group === "string" && GROUP_LABEL_RE.test(action.group) ? action.group : undefined;
          if (group && typeof win.id === "number") {
            try {
              await moveNamedGroupToWindow(group, win.id);
            } catch (error) {
              groupWarning = String(error);
            }
          }
          groupId = group ? await addTabToNamedGroup(firstTab.id, group, action.groupColor) : await addTabToInterceptorGroup(firstTab.id);
          try {
            const landed = await chrome.tabs.get(firstTab.id);
            if (landed.windowId !== win.id) {
              const placementWarning = group ? `group '${group}' could not be moved, so the tab joined it in window ${landed.windowId} and has no window of its own` : `the tab joined the shared default group in window ${landed.windowId}, so it has no window of its own; pass --group <label> to get one`;
              groupWarning = [groupWarning, placementWarning].filter(Boolean).join("; ");
            }
          } catch {}
        }
        return {
          success: true,
          data: {
            windowId: win.id,
            groupId,
            tabs: win.tabs?.map((t) => ({ id: t.id, url: t.url })),
            ...groupWarning ? { groupWarning } : {}
          }
        };
      }
      case "window_close": {
        const windowId = windowIdFromAction(action);
        if (windowId === undefined)
          return { success: false, error: "window_close requires a window id" };
        await withWindowTimeout("window_close", (async () => {
          const windowTabs = await chrome.tabs.query({ windowId });
          await ungroupBeforeClose(windowTabs.map((t) => t.id).filter((id) => typeof id === "number"));
        })(), WINDOW_CLOSE_PREP_TIMEOUT_MS).catch(() => {});
        await withWindowTimeout("window_close", chrome.windows.remove(windowId));
        return { success: true };
      }
      case "window_focus": {
        const windowId = windowIdFromAction(action);
        if (windowId === undefined)
          return { success: false, error: "window_focus requires a window id" };
        await withWindowTimeout("window_focus", chrome.windows.update(windowId, { focused: true }));
        return { success: true };
      }
      case "window_resize": {
        const targetId = windowIdFromAction(action) ?? (await withWindowTimeout("window_getCurrent", chrome.windows.getCurrent())).id;
        if (targetId === undefined)
          return { success: false, error: "no target window id available" };
        await withWindowTimeout("window_resize", chrome.windows.update(targetId, windowUpdateInfoFromAction(action)));
        return { success: true };
      }
      case "window_list":
      case "window_get_all": {
        const windows = await withWindowTimeout("window_list", chrome.windows.getAll({ populate: true }));
        return {
          success: true,
          data: windows.map((w) => ({
            id: w.id,
            type: w.type,
            state: w.state,
            focused: w.focused,
            width: w.width,
            height: w.height,
            left: w.left,
            top: w.top,
            incognito: w.incognito,
            tabs: w.tabs?.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }))
          }))
        };
      }
    }
    return { success: false, error: `unknown window action: ${action.type}` };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// extension/src/background/capabilities/os-input.ts
var FOREGROUND_HINT = "trusted OS input reaches a tab only when it is the active tab of a window that is not minimized. " + "Try synthetic input first (drop --trusted; dispatched events carry the trust marker most sites check). " + "If the page really needs an OS click, run `interceptor window new --tab <id>`: it gives the tab its own background window, and a full install then delivers the click there without changing the frontmost app. " + "`tab switch` belongs only in that window. Never switch tabs in a window the user is working in.";
async function requireForegroundTab(tabId, backgroundOk = false, nativeInput) {
  const hint = nativeInput === "win32" ? "Windows browser trusted input requires the target tab visible in the foreground window of that desktop session. Bring that browser window to the foreground in the session, or use synthetic input." : FOREGROUND_HINT;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) {
    return { ok: false, result: { success: false, error: `tab ${tabId} not found` } };
  }
  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win) {
    return { ok: false, result: { success: false, error: `window ${tab.windowId} not found for tab ${tabId}` } };
  }
  const moveTarget = backgroundOk && hasTabGroupApi() ? { moveTabId: tabId } : {};
  if (win.state === "minimized") {
    return { ok: false, result: {
      success: false,
      delivered: false,
      error: `window ${tab.windowId} is minimized — trusted OS input needs on-screen pixels to hit`,
      data: { hint, windowState: win.state, ...moveTarget }
    } };
  }
  if (!tab.active) {
    return { ok: false, result: {
      success: false,
      delivered: false,
      error: `tab ${tabId} is not the active tab of window ${tab.windowId} — a trusted OS event would hit the window's visible tab instead`,
      data: { hint, ...moveTarget }
    } };
  }
  const windowBounds = {
    left: win.left || 0,
    top: win.top || 0,
    width: win.width || 0,
    height: win.height || 0
  };
  if (!win.focused) {
    const error = `window ${tab.windowId} is not the OS-focused window — trusted OS events are routed by the OS to whatever is frontmost, not to the target tab`;
    if (!backgroundOk) {
      return { ok: false, result: { success: false, delivered: false, error, data: { hint } } };
    }
    return { ok: true, windowBounds, background: { title: tab.title || "", error, hint, tabId } };
  }
  return { ok: true, windowBounds, ...nativeInput ? { background: {
    title: tab.title || "",
    error: "native browser input target unavailable",
    hint,
    tabId,
    foreground: nativeInput === "win32"
  } } : {} };
}
async function chromeUiHeightFor(tabId, windowHeight, viewportHeight) {
  const fallback = 88 + (debuggerAttached.has(tabId) ? 35 : 0);
  if (typeof viewportHeight !== "number")
    return fallback;
  let zoom = 1;
  try {
    zoom = await chrome.tabs.getZoom(tabId);
  } catch {
    return fallback;
  }
  const fromViewport = windowHeight - viewportHeight;
  return zoom === 1 && fromViewport >= 0 && fromViewport <= 200 ? fromViewport : fallback;
}
var ARM_TIMEOUT_MS = 500;
async function armReceipt(tabId, frameId, point) {
  const armed = await Promise.race([
    sendToContentScript(tabId, { type: "input_watch", ...point }, frameId).catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), ARM_TIMEOUT_MS))
  ]);
  return armed?.success === true && armed.data?.armed === true;
}
async function rectIn(tabId, query, frameId) {
  const result = await sendToContentScript(tabId, { type: "rect", ...query }, frameId);
  return result.success && result.data ? result.data : null;
}
async function frameOrigin(tabId, frameId) {
  const frames = await chrome.webNavigation?.getAllFrames({ tabId }).catch(() => null) ?? [];
  let left = 0;
  let top = 0;
  let host = null;
  for (let id = frameId, hops = 0;id !== 0; hops++) {
    const frame = frames.find((f) => f.frameId === id);
    if (!frame || frame.parentFrameId < 0 || hops > 16)
      return null;
    host = await rectIn(tabId, { hostOfFrame: id, hostUrl: frame.url }, frame.parentFrameId);
    if (!host)
      return null;
    left += host.left;
    top += host.top;
    id = frame.parentFrameId;
  }
  return host && { ...host, left, top };
}
async function handleOsInputActions(action, tabId) {
  const backgroundOk = action.backgroundOk === true;
  if (action.osInput !== undefined && ["os_click", "os_key", "os_type", "os_move"].includes(action.type)) {
    const op = osInputSupport(action.osInput)[action.type.slice(3)];
    if (!op.available)
      return { success: false, delivered: false, error: op.reason, data: { hint: "Read capabilities for the current host's qualified input operations" } };
  }
  switch (action.type) {
    case "os_receipt":
      return sendToContentScript(tabId, { type: "input_watch_read" }, action.frameId);
    case "os_detach":
      try {
        return { success: true, data: await detachTab(tabId) };
      } catch (err) {
        return { success: false, error: err.message };
      }
    case "os_return":
      try {
        await returnTab(tabId, action.home);
        return { success: true };
      } catch (err) {
        return { success: false, error: err.message };
      }
    case "os_click": {
      const fg = await requireForegroundTab(tabId, backgroundOk, action.nativeInput);
      if (!fg.ok)
        return fg.result;
      const windowBounds = fg.windowBounds;
      let pageX = action.x;
      let pageY = action.y;
      let viewportHeight;
      let pageHidden = false;
      const frameId = typeof action.frameId === "number" ? action.frameId : 0;
      const origin = frameId !== 0 ? await frameOrigin(tabId, frameId) : null;
      if (frameId !== 0 && !origin) {
        return {
          success: false,
          error: `could not locate iframe ${frameId} in the page, so nothing was clicked. ` + "Click by screen point instead: 'interceptor macos click X,Y --app <browser> --window <id>'"
        };
      }
      if ((action.index !== undefined || action.ref) && (pageX === undefined || pageY === undefined)) {
        const rect = await rectIn(tabId, { index: action.index, ref: action.ref }, frameId || undefined);
        if (!rect) {
          return { success: false, error: "failed to get element coordinates for os_click" };
        }
        pageX = rect.left + rect.width / 2;
        pageY = rect.top + rect.height / 2;
        viewportHeight = rect.viewportHeight;
        pageHidden = rect.pageHidden === true;
      }
      if (pageX === undefined || pageY === undefined) {
        return { success: false, error: "os_click requires element target or x,y coordinates" };
      }
      if (origin) {
        pageX += origin.left;
        pageY += origin.top;
        viewportHeight = origin.viewportHeight;
        pageHidden = origin.pageHidden === true;
      }
      const chromeUiHeight = action.chromeUiHeight || await chromeUiHeightFor(tabId, windowBounds.height, viewportHeight);
      const watching = fg.background ? await armReceipt(tabId, frameId || undefined, origin ? undefined : { x: pageX, y: pageY }) : false;
      return {
        success: true,
        data: {
          method: "os_event",
          screenTarget: { pageX, pageY },
          windowBounds,
          button: action.button || "left",
          clickCount: action.clickCount || 1,
          chromeUiHeight,
          ...fg.background ? { background: { ...fg.background, pageHidden, watching, frameId } } : {}
        }
      };
    }
    case "os_key": {
      const fg = await requireForegroundTab(tabId, backgroundOk, action.nativeInput);
      if (!fg.ok)
        return fg.result;
      const chord = (action.modifiers ?? []).some((m) => /^(cmd|command|meta|win|super|ctrl|control)$/i.test(m));
      const watching = fg.background && !chord ? await armReceipt(tabId) : false;
      return { success: true, data: {
        method: "os_event",
        key: action.key,
        modifiers: action.modifiers || [],
        ...fg.background ? { background: { ...fg.background, watching }, windowBounds: fg.windowBounds } : {}
      } };
    }
    case "os_type": {
      const refused = (result) => action.sensitive === true ? { ...result, delivered: false } : result;
      const fg = await requireForegroundTab(tabId, backgroundOk, action.nativeInput);
      if (!fg.ok)
        return refused(fg.result);
      const frameId = (action.ref || action.index !== undefined) && typeof action.frameId === "number" ? action.frameId : undefined;
      if (action.index !== undefined || action.ref || action.sensitive === true) {
        const focused = await sendToContentScript(tabId, {
          type: "focus",
          index: action.index,
          ref: action.ref,
          sensitive: action.sensitive,
          focused: action.index === undefined && !action.ref,
          checkedSite: action.checkedSite
        }, frameId);
        if (!focused.success)
          return refused(focused);
        await new Promise((r) => setTimeout(r, 50));
      }
      const watching = fg.background ? await armReceipt(tabId, frameId) : false;
      return { success: true, data: {
        method: "os_event",
        text: action.text,
        ...fg.background ? { background: { ...fg.background, watching, frameId }, windowBounds: fg.windowBounds } : {}
      } };
    }
    case "os_move": {
      const fg = await requireForegroundTab(tabId);
      if (!fg.ok)
        return fg.result;
      const windowBounds = fg.windowBounds;
      const chromeUiHeight = action.chromeUiHeight || 88 + (debuggerAttached.has(tabId) ? 35 : 0);
      return {
        success: true,
        data: {
          method: "os_event",
          path: action.path,
          windowBounds,
          duration: action.duration || 100,
          chromeUiHeight
        }
      };
    }
  }
  return { success: false, error: `unknown os_input action: ${action.type}` };
}

// extension/src/background/capabilities/capture-stream.ts
async function handleCaptureStreamActions(action, tabId) {
  switch (action.type) {
    case "capture_start": {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"]
      });
      if (contexts.length === 0) {
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["USER_MEDIA"],
          justification: "Tab capture stream processing"
        });
      }
      chrome.runtime.sendMessage({ target: "offscreen", type: "capture_start", streamId });
      return { success: true, data: { streamId, tabId } };
    }
    case "capture_frame": {
      const fmt = action.format === "png" ? "image/png" : "image/jpeg";
      const qual = action.quality || 50;
      const frameResult = await sendToOffscreen({
        type: "capture_frame",
        format: fmt,
        quality: qual / 100
      });
      if (!frameResult.success)
        return { success: false, error: frameResult.error };
      return { success: true, data: { dataUrl: frameResult.data } };
    }
    case "capture_stop": {
      await sendToOffscreen({ type: "capture_stop" });
      try {
        await chrome.offscreen.closeDocument();
      } catch {}
      return { success: true };
    }
    case "canvas_diff": {
      const diffResult = await sendToOffscreen({
        type: "diff",
        image1: action.image1,
        image2: action.image2,
        threshold: action.threshold || 0,
        returnImage: action.returnImage || false
      });
      if (!diffResult.success)
        return { success: false, error: diffResult.error };
      return { success: true, data: diffResult.data };
    }
  }
  return { success: false, error: `unknown capture action: ${action.type}` };
}

// extension/src/page-channel.ts
var prefix = "gscbidtfuv";
var CH = {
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
var TT_POLICY_NAME = "tt-e";
var SINK_TT_POLICY_NAME = "tt-s";

// extension/src/background/capabilities/canvas.ts
async function executeInMainWorld(tabId, func, args = []) {
  const mapped = args.map((arg) => arg === undefined ? null : arg);
  if (chrome.userScripts && typeof chrome.userScripts.execute === "function") {
    try {
      const argsLiteral = "[" + args.map((a) => a === undefined ? "undefined" : JSON.stringify(a)).join(",") + "]";
      const code = `(${func.toString()}).apply(null, ${argsLiteral})`;
      const results = await chrome.userScripts.execute({
        target: { tabId },
        world: "MAIN",
        js: [{ code }]
      });
      const first = results?.[0];
      if (first && !first.error)
        return first.result;
    } catch {}
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: mapped,
    func
  });
  return results[0]?.result;
}
function hostCanvasSignals(limit = 20, obsKey) {
  function summarizeCanvasKinds(entries) {
    const out = {};
    for (const entry of entries) {
      const kind = String(entry.kind || "").trim();
      if (!kind)
        continue;
      out[kind] = (out[kind] || 0) + 1;
    }
    return out;
  }
  const canvases = Array.from(document.querySelectorAll("canvas"));
  const max = Number.isFinite(limit) && limit > 0 ? limit : 20;
  const safeSlice = (arr) => arr.slice(0, max);
  function parseLocalStorageJson(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw)
        return { exists: false };
      const parsed = JSON.parse(raw);
      return {
        exists: true,
        rawLength: raw.length,
        type: Array.isArray(parsed) ? "array" : typeof parsed,
        keys: parsed && typeof parsed === "object" ? Object.keys(parsed).slice(0, max) : undefined,
        preview: JSON.stringify(parsed).slice(0, 600)
      };
    } catch {
      const raw = localStorage.getItem(key);
      return raw ? { exists: true, rawLength: raw.length, type: "raw", preview: raw.slice(0, 600) } : { exists: false };
    }
  }
  const docsIframe = document.querySelector(".docs-texteventtarget-iframe");
  let docsTextboxSummary = { exists: false };
  try {
    const docsTextbox = docsIframe?.contentDocument?.querySelector('[role="textbox"], [contenteditable]');
    if (docsTextbox) {
      const text = (docsTextbox.textContent || "").toString();
      docsTextboxSummary = { exists: true, textLength: text.length, textSample: text.slice(0, 240) };
    }
  } catch {}
  const candidateGlobals = Object.keys(window).filter((k) => /docs|kix|save|revision|model|collab|firebase|socket|scene|app|element|excal/i.test(k)).slice(0, max);
  const candidateGlobalDetails = Object.fromEntries(candidateGlobals.slice(0, Math.min(max, 15)).map((key) => {
    const value = window[key];
    return [key, {
      type: typeof value,
      isArray: Array.isArray(value),
      ctor: value && value.constructor?.name || null,
      keys: value && typeof value === "object" ? Object.keys(value).slice(0, 12) : undefined
    }];
  }));
  const observer = (() => {
    if (!obsKey)
      return null;
    const detail = {};
    try {
      document.dispatchEvent(new CustomEvent(obsKey, { detail }));
    } catch {}
    return detail.observer || null;
  })();
  const excalidrawScene = parseLocalStorageJson("excalidraw");
  const docsSemanticMirror = !!docsTextboxSummary.exists;
  const observerReasons = Array.isArray(observer?.partialCoverageReasons) ? observer.partialCoverageReasons.slice() : [];
  const strategyHint = docsSemanticMirror ? "semantic-mirror" : excalidrawScene.exists ? "host-model" : observerReasons.includes("drawImage") ? "classify-then-ocr" : "inspect-canvas";
  return {
    href: location.href,
    host: location.host,
    canvasCount: canvases.length,
    canvases: safeSlice(canvases.map((c, i) => ({
      index: i,
      className: c.className || "",
      id: c.id || "",
      width: c.width,
      height: c.height
    }))),
    features: {
      offscreenCanvas: typeof OffscreenCanvas !== "undefined",
      createImageBitmap: typeof createImageBitmap === "function",
      worker: typeof Worker === "function",
      imageBitmapRenderingContext: typeof window.ImageBitmapRenderingContext !== "undefined"
    },
    observer: observer ? {
      installed: true,
      canvasCount: Array.isArray(observer.canvases) ? observer.canvases.length : undefined,
      logSize: Array.isArray(observer.log) ? observer.log.length : undefined,
      objectCount: Array.isArray(observer.objects) ? observer.objects.length : undefined,
      kindCounts: summarizeCanvasKinds(Array.isArray(observer.log) ? observer.log : []),
      partialCoverageReasons: observerReasons
    } : { installed: false },
    strategyHint,
    strategyReasons: [
      docsSemanticMirror ? "hidden semantic mirror present" : null,
      excalidrawScene.exists ? "host scene model present in localStorage" : null,
      observerReasons.includes("drawImage") ? "drawImage-heavy canvas pipeline" : null,
      observerReasons.includes("offscreenCanvas") ? "offscreen canvas signal present" : null
    ].filter(Boolean),
    docs: {
      textEventIframe: !!docsIframe,
      textbox: docsTextboxSummary,
      pageCount: document.querySelectorAll(".kix-page-paginated").length,
      tileCount: document.querySelectorAll(".kix-canvas-tile-content").length
    },
    excalidraw: {
      globals: candidateGlobals.filter((k) => /excal/i.test(k)).slice(0, max),
      localStorage: {
        scene: excalidrawScene,
        appState: parseLocalStorageJson("excalidraw-state"),
        collab: parseLocalStorageJson("excalidraw-collab")
      }
    },
    globals: candidateGlobalDetails
  };
}
function canvasAccessibleText(canvasIndex) {
  const canvases = Array.from(document.querySelectorAll("canvas"));
  const c = canvases[canvasIndex];
  if (!c)
    return { found: false, error: "canvas index out of range", canvasCount: canvases.length };
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const byIds = (ids) => !ids ? "" : ids.split(/\s+/).map((id) => norm(document.getElementById(id)?.textContent)).filter(Boolean).join(" ");
  const sources = {};
  const ariaLabel = norm(c.getAttribute("aria-label"));
  if (ariaLabel)
    sources.ariaLabel = ariaLabel;
  const ariaLabelledby = byIds(c.getAttribute("aria-labelledby"));
  if (ariaLabelledby)
    sources.ariaLabelledby = ariaLabelledby;
  const fallback = norm(c.textContent);
  if (fallback)
    sources.fallback = fallback;
  const fig = c.closest("figure");
  const figcaption = fig ? norm(fig.querySelector("figcaption")?.textContent) : "";
  if (figcaption)
    sources.figcaption = figcaption;
  const ariaDescribedby = byIds(c.getAttribute("aria-describedby"));
  if (ariaDescribedby)
    sources.ariaDescribedby = ariaDescribedby;
  const title = norm(c.getAttribute("title"));
  if (title)
    sources.title = title;
  const text = [
    sources.ariaLabel,
    sources.ariaLabelledby,
    sources.fallback,
    sources.figcaption,
    sources.ariaDescribedby,
    sources.title
  ].filter(Boolean).join(`
`);
  return {
    found: !!text,
    text,
    role: c.getAttribute("role") || "",
    sources,
    canvasCount: canvases.length
  };
}
function canvasObserverSummary(limit = 100, kinds, canvasIndex, obsKey) {
  function normalize(kind) {
    return String(kind || "").trim();
  }
  function summarize(entries) {
    const out = {};
    for (const entry of entries) {
      const kind = normalize(entry.kind);
      if (!kind)
        continue;
      out[kind] = (out[kind] || 0) + 1;
    }
    return out;
  }
  function resolveCanvasId(observer, canvasIndex) {
    if (canvasIndex === undefined || canvasIndex === null)
      return;
    const canvases = Array.isArray(observer?.canvases) ? observer.canvases.slice() : [];
    const ordered = canvases.sort((a, b) => {
      const left = typeof a.domIndex === "number" ? a.domIndex : Number.MAX_SAFE_INTEGER;
      const right = typeof b.domIndex === "number" ? b.domIndex : Number.MAX_SAFE_INTEGER;
      if (left !== right)
        return left - right;
      return String(a.canvasId || "").localeCompare(String(b.canvasId || ""));
    });
    const canvasId = ordered[canvasIndex]?.canvasId;
    return typeof canvasId === "string" && canvasId ? canvasId : null;
  }
  const observer = (() => {
    if (!obsKey)
      return null;
    const detail = {};
    try {
      document.dispatchEvent(new CustomEvent(obsKey, { detail }));
    } catch {}
    return detail.observer || null;
  })();
  if (!observer || !Array.isArray(observer.log)) {
    return {
      installed: false,
      entries: [],
      total: 0,
      kindCounts: {},
      diagnostics: { reason: "observer not installed" }
    };
  }
  const kindFilter = (kinds || []).map(normalize).filter(Boolean);
  const canvasId = resolveCanvasId(observer, canvasIndex);
  let entries = observer.log.slice();
  if (canvasId === null)
    entries = [];
  else if (canvasId)
    entries = entries.filter((entry) => String(entry.canvasId || "") === canvasId);
  if (kindFilter.length > 0) {
    entries = entries.filter((entry) => kindFilter.includes(normalize(entry.kind)));
  }
  const bounded = entries.slice(-Math.max(1, limit));
  return {
    installed: true,
    total: entries.length,
    kindCounts: summarize(entries),
    entries: bounded
  };
}
function canvasObserverObjectsSummary(limit = 100, kind, canvasIndex, obsKey) {
  function normalize(value) {
    return String(value || "").trim();
  }
  function resolveCanvasId(observer, canvasIndex) {
    if (canvasIndex === undefined || canvasIndex === null)
      return;
    const canvases = Array.isArray(observer?.canvases) ? observer.canvases.slice() : [];
    const ordered = canvases.sort((a, b) => {
      const left = typeof a.domIndex === "number" ? a.domIndex : Number.MAX_SAFE_INTEGER;
      const right = typeof b.domIndex === "number" ? b.domIndex : Number.MAX_SAFE_INTEGER;
      if (left !== right)
        return left - right;
      return String(a.canvasId || "").localeCompare(String(b.canvasId || ""));
    });
    const canvasId = ordered[canvasIndex]?.canvasId;
    return typeof canvasId === "string" && canvasId ? canvasId : null;
  }
  const observer = (() => {
    if (!obsKey)
      return null;
    const detail = {};
    try {
      document.dispatchEvent(new CustomEvent(obsKey, { detail }));
    } catch {}
    return detail.observer || null;
  })();
  if (!observer || !Array.isArray(observer.objects)) {
    return {
      installed: false,
      objects: [],
      total: 0,
      diagnostics: { reason: "observer not installed" }
    };
  }
  const kindFilter = normalize(kind);
  const canvasId = resolveCanvasId(observer, canvasIndex);
  let objects = observer.objects.slice();
  if (canvasId === null)
    objects = [];
  else if (canvasId)
    objects = objects.filter((entry) => String(entry.canvasId || "") === canvasId);
  if (kindFilter) {
    objects = objects.filter((entry) => normalize(entry.kind) === kindFilter);
  }
  return {
    installed: true,
    total: objects.length,
    objects: objects.slice(-Math.max(1, limit))
  };
}
function walkCanvasElements() {
  const canvases = Array.from(document.querySelectorAll("canvas"));
  function walkShadowRoots(root) {
    const found = [];
    const children = Array.from(root.children);
    for (const child of children) {
      if (child.tagName === "CANVAS")
        found.push(child);
      const shadow = child.shadowRoot;
      if (shadow)
        found.push(...walkShadowRoots(shadow));
      found.push(...walkShadowRoots(child));
    }
    return found;
  }
  const shadowCanvases = document.body ? walkShadowRoots(document.body) : [];
  const all = [...new Set([...canvases, ...shadowCanvases])];
  return all.map((c, i) => {
    const rect = c.getBoundingClientRect();
    let contextType = "none";
    try {
      if (c.getContext("2d"))
        contextType = "2d";
      else if (c.getContext("webgl2"))
        contextType = "webgl2";
      else if (c.getContext("webgl"))
        contextType = "webgl";
      else if (c.getContext("bitmaprenderer"))
        contextType = "bitmaprenderer";
    } catch {}
    const style = getComputedStyle(c);
    const hidden = style.display === "none" || style.visibility === "hidden" || c.width === 0 && c.height === 0;
    return {
      index: i,
      width: c.width,
      height: c.height,
      cssWidth: rect.width,
      cssHeight: rect.height,
      x: rect.x,
      y: rect.y,
      contextType,
      hidden,
      id: c.id || undefined,
      className: c.className || undefined
    };
  });
}
function inferRouteCandidates(entries, filter, limit = 20) {
  const normalizedFilter = (filter || "").toLowerCase();
  const candidates = new Map;
  for (const entry of entries) {
    if (!entry.url)
      continue;
    const sampleUrl = entry.url;
    const absoluteUrl = entry.url.startsWith("http") ? entry.url : (() => {
      try {
        return new URL(entry.url, entry.tabUrl || "https://example.invalid").toString();
      } catch {
        return entry.url;
      }
    })();
    let route = absoluteUrl;
    try {
      const url = new URL(absoluteUrl, entry.tabUrl || undefined);
      route = `${url.origin}${url.pathname}`;
    } catch {}
    if (normalizedFilter && !route.toLowerCase().includes(normalizedFilter) && !sampleUrl.toLowerCase().includes(normalizedFilter)) {
      continue;
    }
    const candidate = candidates.get(route) || {
      route,
      methods: new Set,
      statuses: new Set,
      count: 0,
      lastSeen: 0,
      contentTypes: new Set,
      reasons: new Set,
      sampleUrl
    };
    candidate.methods.add(entry.method || "GET");
    candidate.statuses.add(entry.status || 0);
    candidate.count += 1;
    candidate.lastSeen = Math.max(candidate.lastSeen, entry.timestamp || 0);
    if (entry.contentType)
      candidate.contentTypes.add(entry.contentType);
    if (/\/save\b|[?&]save=|\/update\b|\/revision\b|\/sync\b|\/delta\b/i.test(entry.url))
      candidate.reasons.add("mutation-like-route");
    if ((entry.method || "").toUpperCase() !== "GET")
      candidate.reasons.add("non-get");
    if ((entry.contentType || "").toLowerCase().includes("json"))
      candidate.reasons.add("json-response");
    if (entry.body && /revision|ack|delta|operation|clientModel/i.test(entry.body))
      candidate.reasons.add("state-bearing-body");
    candidates.set(route, candidate);
  }
  return [...candidates.values()].map((candidate) => ({
    route: candidate.route,
    sampleUrl: candidate.sampleUrl,
    methods: [...candidate.methods].sort(),
    statuses: [...candidate.statuses].sort((a, b) => a - b),
    contentTypes: [...candidate.contentTypes].sort(),
    count: candidate.count,
    lastSeen: candidate.lastSeen,
    reasons: [...candidate.reasons].sort(),
    score: candidate.count + candidate.reasons.size * 2 + (candidate.methods.has("POST") ? 3 : 0) + ([...candidate.contentTypes].some((ct) => ct.toLowerCase().includes("json")) ? 2 : 0)
  })).sort((a, b) => b.score - a.score || b.count - a.count || b.lastSeen - a.lastSeen).slice(0, Math.max(1, limit));
}
async function handleCanvasActions(action, tabId) {
  switch (action.type) {
    case "canvas_list": {
      const data = await executeInMainWorld(tabId, walkCanvasElements);
      return { success: true, data: data || [] };
    }
    case "canvas_status": {
      const list = await executeInMainWorld(tabId, walkCanvasElements);
      const host = await executeInMainWorld(tabId, hostCanvasSignals, [action.limit, CH.canvasObserver]);
      return {
        success: true,
        data: {
          canvases: list || [],
          host
        }
      };
    }
    case "canvas_model": {
      const data = await executeInMainWorld(tabId, hostCanvasSignals, [action.limit]);
      return { success: true, data };
    }
    case "canvas_log": {
      const data = await executeInMainWorld(tabId, canvasObserverSummary, [action.limit, action.kinds, action.canvasIndex, CH.canvasObserver]);
      return { success: true, data };
    }
    case "canvas_objects": {
      const data = await executeInMainWorld(tabId, canvasObserverObjectsSummary, [action.limit, action.kind, action.canvasIndex, CH.canvasObserver]);
      return { success: true, data };
    }
    case "canvas_routes": {
      const result = await sendNetDirect(tabId, {
        type: "get_net_log"
      });
      if (!result.success) {
        return { success: false, error: result.error || "failed to read passive net log" };
      }
      const entries = (result.data || []).slice();
      const data = inferRouteCandidates(entries, action.filter, action.limit);
      return {
        success: true,
        data: {
          totalEntries: entries.length,
          candidates: data
        }
      };
    }
    case "canvas_ocr": {
      const a11y = await executeInMainWorld(tabId, canvasAccessibleText, [action.canvasIndex]);
      if (a11y && a11y.error) {
        return { success: false, error: a11y.error };
      }
      const hostSignals = await executeInMainWorld(tabId, hostCanvasSignals, [10]);
      const semanticText = hostSignals?.docs?.textbox?.exists ? hostSignals.docs.textbox.textSample || "" : "";
      const a11yText = a11y && a11y.found ? a11y.text || "" : "";
      let text = a11yText || semanticText;
      let source = a11yText ? "accessibility" : semanticText ? "semantic-textbox" : "none";
      let confidence = null;
      let ocrFallbackUsed = false;
      if (!text) {
        const readResult = await handleCanvasActions({
          type: "canvas_read",
          canvasIndex: action.canvasIndex,
          region: action.region,
          format: "png"
        }, tabId);
        const dataUrl = readResult.success ? readResult.data.dataUrl : undefined;
        if (dataUrl) {
          const ocr = await sendToOffscreen({ type: "ocr", dataUrl });
          if (ocr.success && (ocr.data?.text || "").trim()) {
            text = ocr.data.text.trim();
            source = "tesseract";
            confidence = ocr.data?.confidence ?? null;
            ocrFallbackUsed = true;
          }
        }
      }
      return {
        success: true,
        data: {
          text,
          source,
          confidence,
          diagnostics: {
            accessibilityText: !!a11yText,
            accessibilitySources: a11y?.sources || null,
            semanticTextboxAvailable: !!semanticText,
            ocrFallbackUsed,
            hint: text ? undefined : "No accessible/semantic text and pixel OCR found nothing. For a canvas-rendered editor use `interceptor scene text`."
          }
        }
      };
    }
    case "canvas_read": {
      const canvasIdx = action.canvasIndex;
      const fmt = action.format === "png" ? "image/png" : "image/jpeg";
      const qual = action.quality || 0.5;
      const region = action.region;
      const isWebgl = action.webgl;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        args: [canvasIdx, fmt, qual, region ?? null, isWebgl ?? false],
        func: (idx, format, quality, reg, webgl) => {
          const canvases = Array.from(document.querySelectorAll("canvas"));
          const c = canvases[idx];
          if (!c)
            return { success: false, error: `no canvas at index ${idx}` };
          try {
            if (reg) {
              const ctx = c.getContext("2d");
              if (!ctx)
                return { success: false, error: "canvas has no 2d context for region read" };
              const data = ctx.getImageData(reg.x, reg.y, reg.width, reg.height);
              const tmpCanvas = document.createElement("canvas");
              tmpCanvas.width = reg.width;
              tmpCanvas.height = reg.height;
              const tmpCtx = tmpCanvas.getContext("2d");
              tmpCtx.putImageData(data, 0, 0);
              return { success: true, data: tmpCanvas.toDataURL(format, quality) };
            }
            if (webgl) {
              const gl = c.getContext("webgl2") || c.getContext("webgl");
              if (!gl)
                return { success: false, error: "canvas has no webgl context" };
              const pixels = new Uint8Array(c.width * c.height * 4);
              gl.readPixels(0, 0, c.width, c.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
              const tmpCanvas = document.createElement("canvas");
              tmpCanvas.width = c.width;
              tmpCanvas.height = c.height;
              const tmpCtx = tmpCanvas.getContext("2d");
              const imageData = tmpCtx.createImageData(c.width, c.height);
              for (let row = 0;row < c.height; row++) {
                const srcOff = row * c.width * 4;
                const dstOff = (c.height - 1 - row) * c.width * 4;
                imageData.data.set(pixels.subarray(srcOff, srcOff + c.width * 4), dstOff);
              }
              tmpCtx.putImageData(imageData, 0, 0);
              return { success: true, data: tmpCanvas.toDataURL(format, quality) };
            }
            return { success: true, data: c.toDataURL(format, quality) };
          } catch (e) {
            if (e.message?.includes("tainted"))
              return { success: false, error: "canvas is tainted (cross-origin content)" };
            return { success: false, error: e.message };
          }
        }
      });
      const res = results[0]?.result;
      if (!res)
        return { success: false, error: "no result from canvas read" };
      if (!res.success)
        return { success: false, error: res.error };
      const dataUrl = res.data;
      const sizeBytes = Math.round((dataUrl.length - dataUrl.indexOf(",") - 1) * 0.75);
      if (sizeBytes > 800 * 1024) {
        return { success: true, data: { dataUrl, size: sizeBytes, warning: "Response exceeds 800KB — consider JPEG or smaller region" } };
      }
      return { success: true, data: { dataUrl, size: sizeBytes } };
    }
  }
  return { success: false, error: `unknown canvas action: ${action.type}` };
}

// extension/src/background/tab-lifecycle.ts
var DEFAULT_TAB_LIFECYCLE = {
  reuse: true,
  idleCloseMinutes: 10,
  closeGroupWhenDone: false
};
var STORAGE_KEY = "tabLifecycle";
var SWEEP_LOG_KEY = "tabLifecycleSweepLog";
var GROUP_LAST_SEEN_PREFIX = "groupLastSeen:";
function normalizeTabLifecycle(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const reuse = typeof obj.reuse === "boolean" ? obj.reuse : DEFAULT_TAB_LIFECYCLE.reuse;
  let idle = DEFAULT_TAB_LIFECYCLE.idleCloseMinutes;
  if (typeof obj.idleCloseMinutes === "number" && Number.isFinite(obj.idleCloseMinutes)) {
    idle = Math.max(0, Math.round(obj.idleCloseMinutes));
  }
  const closeGroupWhenDone = typeof obj.closeGroupWhenDone === "boolean" ? obj.closeGroupWhenDone : DEFAULT_TAB_LIFECYCLE.closeGroupWhenDone;
  return { reuse, idleCloseMinutes: idle, closeGroupWhenDone };
}
function policyMayDecideReuse(action) {
  return action.reuse === undefined && action.reusePolicy === true && typeof action.group === "string" && action.group.length > 0;
}
async function readArea(area) {
  try {
    const storageArea = chrome.storage[area];
    if (!storageArea || typeof storageArea.get !== "function")
      return;
    const stored = await storageArea.get(STORAGE_KEY);
    const raw = stored?.[STORAGE_KEY];
    if (raw === undefined || raw === null)
      return;
    return normalizeTabLifecycle(raw);
  } catch {
    return;
  }
}
async function resolveTabLifecycle() {
  const managed = await readArea("managed");
  if (managed)
    return { policy: managed, source: "managed" };
  const local = await readArea("local");
  if (local)
    return { policy: local, source: "local" };
  return { policy: { ...DEFAULT_TAB_LIFECYCLE }, source: "default" };
}
function sessionArea3() {
  const storage = chrome.storage;
  return storage.session ?? chrome.storage.local;
}
function stampKey(label) {
  return `${GROUP_LAST_SEEN_PREFIX}${label}`;
}
function recordGroupActivity(label) {
  try {
    sessionArea3().set({ [stampKey(label ?? "")]: Date.now() }).catch(() => {});
  } catch {}
}
var REOPEN_WINDOW_MS = 24 * 60 * 60 * 1000;
var REOPEN_FLOORS_KEY = "groupReopenFloors";
function pickReopen(log, label, now, floor = 0) {
  for (let i = log.length - 1;i >= 0; i--) {
    const e = log[i];
    if (!e || e.group !== label)
      continue;
    const closedAt = typeof e.at === "string" ? Date.parse(e.at) : NaN;
    if (!Number.isFinite(closedAt) || closedAt <= floor || now - closedAt > REOPEN_WINDOW_MS)
      return null;
    const urls = Array.isArray(e.urls) ? e.urls.filter((u) => typeof u === "string" && /^https?:|^file:/.test(u)) : [];
    if (!urls.length)
      return null;
    return { url: urls[urls.length - 1], closedAt, minutesAgo: Math.max(0, Math.round((now - closedAt) / 60000)) };
  }
  return null;
}
async function readReopenFloors() {
  const stored = await chrome.storage.local.get(REOPEN_FLOORS_KEY);
  const floors = stored?.[REOPEN_FLOORS_KEY];
  const out = Object.create(null);
  if (floors && typeof floors === "object")
    for (const [k, v] of Object.entries(floors))
      out[k] = Number(v);
  return out;
}
var floorWrites = Promise.resolve();
function setReopenFloor(label, at = Date.now()) {
  floorWrites = floorWrites.then(async () => {
    const floors = await readReopenFloors();
    for (const [key, t] of Object.entries(floors))
      if (!(at - Number(t) < REOPEN_WINDOW_MS))
        delete floors[key];
    floors[label] = Math.max(at, Number(floors[label]) || 0);
    await chrome.storage.local.set({ [REOPEN_FLOORS_KEY]: floors });
  }).catch(() => {});
  return floorWrites;
}
async function reopenFloor(label) {
  await floorWrites;
  try {
    return Number((await readReopenFloors())[label]) || 0;
  } catch {
    return 0;
  }
}
async function lastReapedUrl(label, now = Date.now()) {
  if (!label)
    return null;
  try {
    const stored = await chrome.storage.local.get(SWEEP_LOG_KEY);
    const log = Array.isArray(stored?.[SWEEP_LOG_KEY]) ? stored[SWEEP_LOG_KEY] : [];
    return pickReopen(log, label, now, await reopenFloor(label));
  } catch {
    return null;
  }
}

// extension/src/background/switch-back.ts
function priorActiveKey(windowId) {
  return `priorActive:${windowId}`;
}
function sessionArea4() {
  const storage = chrome.storage;
  return storage.session ?? chrome.storage.local;
}
async function rememberPriorActive(targetId, group, isManaged = isTabInAnyManagedGroup) {
  try {
    const target = await chrome.tabs.get(targetId);
    const [prior] = await chrome.tabs.query({ active: true, windowId: target.windowId });
    if (typeof prior?.id !== "number" || prior.id === targetId)
      return;
    let managed = false;
    try {
      managed = await isManaged(prior.id);
    } catch {}
    if (managed)
      return;
    const record = { tabId: prior.id, group: group ?? null };
    await sessionArea4().set({ [priorActiveKey(target.windowId)]: record });
  } catch {}
}
async function consumeSwitchBack(tabId, group) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const key = priorActiveKey(tab.windowId);
    const stored = (await sessionArea4().get(key))[key];
    if (!stored || stored.tabId !== tabId || stored.group !== (group ?? null))
      return false;
    await sessionArea4().remove(key);
    return true;
  } catch {
    return false;
  }
}

// extension/src/background/tab-keepalive.ts
var KEEPALIVE_NOTE = "the page now reads visible and its animation-frame callbacks run on a timer while the tab is hidden; " + "IntersectionObserver and ResizeObserver callbacks still wait for a real paint, and Chromium keeps its " + "background timer rate (about one wake-up per second after 10 s hidden)";
function keepaliveKey(tabId) {
  return `keepalive:${tabId}`;
}
function sessionArea5() {
  const storage = chrome.storage;
  return storage.session ?? chrome.storage.local;
}
async function isKeepaliveTab(tabId) {
  const key = keepaliveKey(tabId);
  const stored = await sessionArea5().get(key);
  return stored[key] === true;
}
async function applyKeepalive(tabId, on, frameId) {
  const scripting = chrome.scripting;
  if (!scripting || typeof scripting.executeScript !== "function") {
    throw new Error("tab keepalive needs chrome.scripting (MV3); this browser package does not provide it");
  }
  const results = await scripting.executeScript({
    target: frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] },
    world: "MAIN",
    injectImmediately: true,
    args: [CH.keepalive, on],
    func: (eventName, enable) => {
      const detail = { on: enable };
      try {
        document.dispatchEvent(new CustomEvent(eventName, { detail }));
      } catch {}
      return detail.ok === true;
    }
  });
  const main = results.find((r) => r.frameId === 0) ?? results[0];
  return { installed: main?.result === true };
}
async function setKeepalive(tabId, on) {
  let applied;
  try {
    applied = await applyKeepalive(tabId, on);
  } catch (err) {
    return { success: false, error: err.message };
  }
  if (!applied.installed) {
    return {
      success: false,
      error: `keep-alive hooks are not installed in tab ${tabId} (a chrome:// page, or a page loaded before the extension) — reload the tab and retry`
    };
  }
  if (on)
    await sessionArea5().set({ [keepaliveKey(tabId)]: true });
  else
    await sessionArea5().remove(keepaliveKey(tabId));
  return {
    success: true,
    data: { tabId, keepalive: on, note: on ? KEEPALIVE_NOTE : "the page reads its real visibility again" }
  };
}
function registerKeepaliveListeners() {
  const nav = chrome.webNavigation;
  nav?.onCommitted?.addListener(async (details) => {
    try {
      if (await isKeepaliveTab(details.tabId))
        await applyKeepalive(details.tabId, true, details.frameId);
    } catch {}
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    Promise.resolve(sessionArea5().remove(keepaliveKey(tabId))).catch(() => {
      return;
    });
  });
}

// extension/src/background/capabilities/tabs.ts
function activeTabKey(group) {
  return group ? `activeTabId:${group}` : "activeTabId";
}
function sessionArea6() {
  const storage = chrome.storage;
  return storage.session ?? chrome.storage.local;
}
function groupWarningFor(groupId, groupApiAvailable) {
  if (groupId === -1 && groupApiAvailable) {
    return "tab was not added to a tab group (non-normal window or transient group failure) — per-agent group isolation is not in effect for this tab";
  }
  return;
}
async function resolveNormalWindowPlacement(focusNew, url, group) {
  if (!chrome.windows || typeof chrome.windows.getAll !== "function")
    return {};
  try {
    const normal = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const home = await managedGroupWindows(group);
    if (home.own !== undefined && normal.some((w) => w.id === home.own))
      return { windowId: home.own };
    const hosting = normal.filter((w) => w.id !== undefined && home.hosting.has(w.id)).sort((a, b) => (home.hosting.get(b.id) ?? 0) - (home.hosting.get(a.id) ?? 0));
    const pool = hosting.length > 0 ? hosting : normal;
    const existing = pool.find((w) => w.focused)?.id ?? pool[0]?.id;
    if (existing !== undefined)
      return { windowId: existing };
    if (typeof chrome.windows.create === "function") {
      const created = await chrome.windows.create({ url, focused: focusNew });
      return { windowId: created?.id, createdTab: created?.tabs?.[0] };
    }
  } catch {}
  return {};
}
async function handleTabActions(action, tabId) {
  switch (action.type) {
    case "tab_create": {
      const targetUrl = action.url || "about:blank";
      const group = typeof action.group === "string" && action.group.length > 0 ? action.group : undefined;
      if (group && !GROUP_LABEL_RE.test(group)) {
        return { success: false, error: `invalid group label '${group}' — must match [A-Za-z0-9_-]{1,32}` };
      }
      let reuseWanted = action.reuse === true;
      if (!reuseWanted && policyMayDecideReuse(action)) {
        try {
          reuseWanted = (await resolveTabLifecycle()).policy.reuse;
        } catch {
          reuseWanted = false;
        }
      }
      if (reuseWanted) {
        const groupId = group ? await ensureNamedGroup(group) : await ensureInterceptorGroup();
        if (groupId !== -1) {
          const groupTabs = await chrome.tabs.query({ groupId });
          if (groupTabs.length > 0) {
            const sorted = groupTabs.filter((t) => typeof t.id === "number").sort((a, b) => b.id - a.id);
            const candidate = sorted[0];
            if (candidate?.id !== undefined) {
              try {
                const reuseActivate = action.active === true;
                let updated = candidate;
                if (action.prepareOnly === true) {
                  updated = reuseActivate ? await chrome.tabs.update(candidate.id, { active: true }) : await chrome.tabs.get(candidate.id);
                } else {
                  const updateProps = { url: targetUrl };
                  if (reuseActivate)
                    updateProps.active = true;
                  updated = await chrome.tabs.update(candidate.id, updateProps);
                  await waitForTabLoad(candidate.id);
                }
                await sessionArea6().set({ [activeTabKey(group)]: candidate.id });
                return {
                  success: true,
                  data: { tabId: candidate.id, url: updated?.url ?? targetUrl, windowId: updated?.windowId ?? candidate.windowId, groupId, group, reused: true }
                };
              } catch {}
            }
          }
        }
      }
      const shouldActivate = action.active === true;
      const placement = await resolveNormalWindowPlacement(shouldActivate, targetUrl, group);
      const newTab = placement.createdTab ?? await chrome.tabs.create({
        url: targetUrl,
        active: shouldActivate,
        ...placement.windowId !== undefined ? { windowId: placement.windowId } : {}
      });
      if (newTab.id) {
        const groupId = group ? await addTabToNamedGroup(newTab.id, group, action.groupColor) : await addTabToInterceptorGroup(newTab.id);
        if (shouldActivate)
          await chrome.tabs.update(newTab.id, { active: true });
        await sessionArea6().set({ [activeTabKey(group)]: newTab.id });
        const data = { tabId: newTab.id, url: newTab.url, windowId: newTab.windowId, groupId, group, reused: false };
        const groupWarning = groupWarningFor(groupId, hasTabGroupApi());
        if (groupWarning)
          data.groupWarning = groupWarning;
        return { success: true, data };
      }
      return { success: true, data: { tabId: newTab.id, url: newTab.url, reused: false } };
    }
    case "tab_close": {
      const closedId = action.tabId || tabId;
      await removeTabsAndEmptiedGroups([closedId]);
      const keys = ["activeTabId", typeof action.group === "string" ? activeTabKey(action.group) : null].filter((k) => !!k);
      const stored = await sessionArea6().get(keys);
      for (const key of keys) {
        if (stored[key] === closedId)
          await sessionArea6().remove(key);
      }
      return { success: true };
    }
    case "tab_switch": {
      const switchId = action.tabId;
      await rememberPriorActive(switchId, typeof action.group === "string" ? action.group : undefined);
      await chrome.tabs.update(switchId, { active: true });
      return { success: true };
    }
    case "tab_keepalive": {
      return setKeepalive(tabId, action.enabled !== false);
    }
    case "tab_list": {
      const tabs = await chrome.tabs.query({});
      await ensureInterceptorGroup();
      await hydrateNamedGroups();
      const namedIds = new Set(namedGroups.values());
      const popups = new Map(await Promise.all(tabs.map(async (t) => [t.id, await popupOwner(t.id)])));
      const tabData = tabs.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        active: t.active,
        windowId: t.windowId,
        muted: t.mutedInfo?.muted,
        pinned: t.pinned,
        groupId: t.groupId,
        managed: interceptorGroupId !== null && t.groupId === interceptorGroupId || namedIds.has(t.groupId) || popups.get(t.id) !== undefined,
        group: labelForGroupId(t.groupId) ?? (popups.get(t.id) || null)
      }));
      return { success: true, data: tabData };
    }
    case "group_list": {
      if (!chrome.tabGroups || typeof chrome.tabGroups.query !== "function") {
        return { success: true, data: [] };
      }
      await ensureInterceptorGroup();
      await hydrateNamedGroups();
      const live = await chrome.tabGroups.query({}).catch(() => []);
      await readoptNamedGroups(live);
      const data = await Promise.all(live.map(async (g) => {
        const groupTabs = await chrome.tabs.query({ groupId: g.id });
        return {
          groupId: g.id,
          title: g.title,
          color: g.color,
          tabCount: groupTabs.length,
          label: labelForGroupId(g.id),
          default: interceptorGroupId !== null && g.id === interceptorGroupId,
          managed: interceptorGroupId !== null && g.id === interceptorGroupId || labelForGroupId(g.id) !== null
        };
      }));
      return { success: true, data };
    }
    case "group_close": {
      const label = action.label;
      if (!label || !GROUP_LABEL_RE.test(label)) {
        return { success: false, error: `group_close requires a valid label (got '${label ?? ""}')` };
      }
      await setReopenFloor(label);
      const groupId = await ensureNamedGroup(label);
      const popups = new Map((await popupsOf(label)).map((id) => [id, label]));
      if (groupId === -1 && popups.size === 0) {
        return { success: false, error: `group '${label}' not found` };
      }
      const groupTabs = groupId === -1 ? [] : await chrome.tabs.query({ groupId });
      const ids = groupTabs.map((t) => t.id).filter((id) => typeof id === "number");
      const closedTabs = await removeTabsAndEmptiedGroups(ids, popups);
      return { success: true, data: { label, groupId, closedTabs } };
    }
    case "tab_duplicate": {
      const dup = await chrome.tabs.duplicate(tabId);
      return { success: true, data: { tabId: dup?.id } };
    }
    case "tab_reload":
      await chrome.tabs.reload(tabId, { bypassCache: !!action.bypassCache });
      await waitForTabLoad(tabId);
      return { success: true };
    case "tab_mute":
      await chrome.tabs.update(tabId, { muted: !!(action.muted ?? true) });
      return { success: true };
    case "tab_pin":
      await chrome.tabs.update(tabId, { pinned: !!(action.pinned ?? true) });
      return { success: true };
    case "tab_zoom_get": {
      const zoom = await chrome.tabs.getZoom(tabId);
      return { success: true, data: { zoom } };
    }
    case "tab_zoom_set":
      await chrome.tabs.setZoom(tabId, action.zoom);
      return { success: true };
    case "tab_group": {
      const groupId = await chrome.tabs.group({
        tabIds: tabId,
        groupId: action.groupId
      });
      if (action.title || action.color) {
        await chrome.tabGroups.update(groupId, {
          title: action.title,
          color: action.color
        });
      }
      return { success: true, data: { groupId } };
    }
    case "tab_ungroup":
      await chrome.tabs.ungroup(tabId);
      return { success: true };
    case "tab_move":
      await chrome.tabs.move(tabId, {
        windowId: action.windowId,
        index: action.index ?? -1
      });
      return { success: true };
    case "tab_discard":
      await chrome.tabs.discard(tabId);
      return { success: true };
  }
  return { success: false, error: `unknown tab action: ${action.type}` };
}

// extension/src/background/capabilities/navigation.ts
var HISTORY_GO_START_MS = 2000;
async function waitForNavigationStart(tabId, beforeUrl, timeoutMs = HISTORY_GO_START_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab)
      return false;
    if (tab.status === "loading" || (tab.url ?? "") !== beforeUrl)
      return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
async function historyGo(tabId, delta, deps = { waitForTabLoad }) {
  const label = delta < 0 ? "back" : "forward";
  const before = await chrome.tabs.get(tabId).catch(() => null);
  if (!before)
    return { success: false, error: `tab ${tabId} not found` };
  const movedAndLoaded = async () => {
    const now = await chrome.tabs.get(tabId).catch(() => null);
    return !!now && now.status === "complete" && !!now.url && now.url !== before.url;
  };
  let apiError;
  try {
    if (delta < 0)
      await chrome.tabs.goBack(tabId);
    else
      await chrome.tabs.goForward(tabId);
    await deps.waitForTabLoad(tabId, undefined, undefined, movedAndLoaded);
    return { success: true };
  } catch (err) {
    apiError = err.message;
  }
  let ack;
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      func: (d) => new Promise((resolve) => {
        for (const ev of ["popstate", "hashchange", "pagehide"])
          addEventListener(ev, () => resolve(ev), { once: true });
        setTimeout(() => resolve(false), 800);
        history.go(d);
      }),
      args: [delta]
    });
    const results = Array.isArray(injected) ? injected.map((r) => r?.result) : [];
    ack = results.find((r) => typeof r === "string");
  } catch (err) {
    if (!await waitForNavigationStart(tabId, before.url ?? "")) {
      return { success: false, error: `${apiError} (page-side history.${label}() also failed: ${err.message})` };
    }
    await deps.waitForTabLoad(tabId, undefined, undefined, movedAndLoaded);
    return { success: true };
  }
  if (ack === "popstate" || ack === "hashchange")
    return { success: true };
  if (!ack && !await waitForNavigationStart(tabId, before.url ?? "")) {
    return { success: false, error: `no ${label} history for tab ${tabId} — nothing to go ${label} to` };
  }
  await deps.waitForTabLoad(tabId, undefined, undefined, movedAndLoaded);
  return { success: true };
}
async function handleNavigationActions(action, tabId) {
  switch (action.type) {
    case "navigate":
      await chrome.tabs.update(tabId, { url: action.url });
      await waitForTabLoad(tabId);
      return { success: true };
    case "go_back":
      return historyGo(tabId, -1);
    case "go_forward":
      return historyGo(tabId, 1);
    case "reload":
      await chrome.tabs.reload(tabId, { bypassCache: !!action.bypassCache });
      await waitForTabLoad(tabId);
      return { success: true };
  }
  return { success: false, error: `unknown navigation action: ${action.type}` };
}

// extension/src/background/capabilities/cookies.ts
async function handleCookieActions(action, _tabId) {
  switch (action.type) {
    case "cookies_get": {
      const cookies = await chrome.cookies.getAll({ domain: action.domain });
      return { success: true, data: cookies };
    }
    case "cookies_set": {
      const cookie = await chrome.cookies.set(action.cookie);
      return { success: true, data: cookie };
    }
    case "cookies_delete":
      await chrome.cookies.remove({ url: action.url, name: action.name });
      return { success: true };
  }
  return { success: false, error: `unknown cookie action: ${action.type}` };
}

// extension/src/background/capabilities/history.ts
async function handleHistoryActions(action, _tabId) {
  switch (action.type) {
    case "history_search": {
      const items = await chrome.history.search({
        text: action.query || "",
        maxResults: action.maxResults || 50,
        startTime: action.startTime,
        endTime: action.endTime
      });
      return {
        success: true,
        data: items.map((i) => ({ url: i.url, title: i.title, lastVisit: i.lastVisitTime, visitCount: i.visitCount }))
      };
    }
    case "history_visits": {
      const visits = await chrome.history.getVisits({ url: action.url });
      return { success: true, data: visits };
    }
    case "history_delete":
      await chrome.history.deleteUrl({ url: action.url });
      return { success: true };
    case "history_delete_range":
      await chrome.history.deleteRange({
        startTime: action.startTime,
        endTime: action.endTime
      });
      return { success: true };
    case "history_delete_all":
      await chrome.history.deleteAll();
      return { success: true };
  }
  return { success: false, error: `unknown history action: ${action.type}` };
}

// extension/src/background/capabilities/bookmarks.ts
async function handleBookmarkActions(action, _tabId) {
  switch (action.type) {
    case "bookmark_tree": {
      const tree = await chrome.bookmarks.getTree();
      return { success: true, data: tree };
    }
    case "bookmark_search": {
      const results = await chrome.bookmarks.search(action.query);
      return {
        success: true,
        data: results.map((b) => ({ id: b.id, title: b.title, url: b.url, parentId: b.parentId }))
      };
    }
    case "bookmark_create": {
      const bm = await chrome.bookmarks.create({
        title: action.title,
        url: action.url,
        parentId: action.parentId
      });
      return { success: true, data: bm };
    }
    case "bookmark_delete":
      await chrome.bookmarks.remove(action.id);
      return { success: true };
    case "bookmark_update":
      await chrome.bookmarks.update(action.id, {
        title: action.title,
        url: action.url
      });
      return { success: true };
  }
  return { success: false, error: `unknown bookmark action: ${action.type}` };
}

// extension/src/background/capabilities/downloads.ts
async function handleDownloadActions(action, _tabId) {
  switch (action.type) {
    case "downloads_start": {
      const downloadId = await chrome.downloads.download({
        url: action.url,
        filename: action.filename,
        saveAs: !!action.saveAs
      });
      return { success: true, data: { downloadId } };
    }
    case "downloads_search": {
      const items = await chrome.downloads.search({
        query: action.query ? [action.query] : undefined,
        limit: action.limit || 20,
        orderBy: ["-startTime"]
      });
      return {
        success: true,
        data: items.map((d) => ({
          id: d.id,
          url: d.url,
          filename: d.filename,
          state: d.state,
          bytesReceived: d.bytesReceived,
          totalBytes: d.totalBytes,
          mime: d.mime,
          startTime: d.startTime
        }))
      };
    }
    case "downloads_cancel":
      await chrome.downloads.cancel(action.downloadId);
      return { success: true };
    case "downloads_pause":
      await chrome.downloads.pause(action.downloadId);
      return { success: true };
    case "downloads_resume":
      await chrome.downloads.resume(action.downloadId);
      return { success: true };
  }
  return { success: false, error: `unknown download action: ${action.type}` };
}

// extension/src/background/capabilities/sessions.ts
async function handleSessionActions(action, _tabId) {
  switch (action.type) {
    case "session_list": {
      const sessions = await chrome.sessions.getRecentlyClosed({
        maxResults: action.maxResults || 10
      });
      return {
        success: true,
        data: sessions.map((s) => ({
          tab: s.tab ? { url: s.tab.url, title: s.tab.title, sessionId: s.tab.sessionId } : undefined,
          window: s.window ? { sessionId: s.window.sessionId, tabCount: s.window.tabs?.length } : undefined,
          lastModified: s.lastModified
        }))
      };
    }
    case "session_restore": {
      const sessionId = action.sessionId;
      if (action.active === true) {
        const restored = await chrome.sessions.restore(sessionId);
        return { success: true, data: { method: "native", ...restored } };
      }
      const recent = await chrome.sessions.getRecentlyClosed();
      const tabs = recent.flatMap((s) => {
        if (s.window?.sessionId === sessionId)
          return s.window.tabs ?? [];
        return [s.tab, ...s.window?.tabs ?? []].filter((t) => t?.sessionId === sessionId);
      });
      const urls = tabs.map((t) => t?.url).filter((u) => typeof u === "string" && u.length > 0);
      if (urls.length === 0) {
        return { success: false, error: `no recently closed tab or window has sessionId '${sessionId}'. Run 'interceptor sessions' to list them.` };
      }
      const group = typeof action.group === "string" ? action.group : undefined;
      const reopened = [];
      for (const url of urls) {
        const created = await handleTabActions({ type: "tab_create", url, reuse: false, group, groupColor: action.groupColor }, 0);
        if (!created.success)
          return created;
        reopened.push({ ...created.data, url });
      }
      recordGroupActivity(group ?? "");
      return {
        success: true,
        data: {
          method: "reopen",
          tabs: reopened,
          note: "Reopened in the background. History and form state are not restored, and the entry stays in 'interceptor sessions'. Pass --activate for the browser's own restore, which brings the tab to the front."
        }
      };
    }
  }
  return { success: false, error: `unknown session action: ${action.type}` };
}

// extension/src/background/capabilities/notifications.ts
async function handleNotificationActions(action, _tabId) {
  switch (action.type) {
    case "notification_create": {
      const notifId = await chrome.notifications.create(action.notifId || "", {
        type: "basic",
        title: action.title || "Interceptor",
        message: action.message || "",
        iconUrl: action.iconUrl || "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
      });
      return { success: true, data: { notifId } };
    }
    case "notification_clear":
      await chrome.notifications.clear(action.notifId);
      return { success: true };
  }
  return { success: false, error: `unknown notification action: ${action.type}` };
}

// extension/src/background/capabilities/search.ts
async function handleSearchActions(action, tabId) {
  const searchApi = chrome.search;
  if (action.type === "search_capability") {
    return {
      success: true,
      data: { available: typeof searchApi?.query === "function" }
    };
  }
  if (action.type === "search_query") {
    if (typeof searchApi?.query !== "function") {
      return {
        success: false,
        error: "websearch is unavailable in this browser context: chrome.search.query is not exposed; no fallback provider was used"
      };
    }
    const query = String(action.query || "");
    if (!query.trim())
      return { success: false, error: "websearch requires a non-empty query" };
    if (!Number.isInteger(tabId) || tabId <= 0) {
      return { success: false, error: "websearch requires a managed target tab" };
    }
    try {
      await searchApi.query({ text: query, tabId });
      return { success: true, data: { tabId, query } };
    } catch (err) {
      return { success: false, error: `default-provider search failed: ${err.message}` };
    }
  }
  return { success: false, error: `unknown search action: ${action.type}` };
}

// extension/src/background/capabilities/browsing-data.ts
async function handleBrowsingDataActions(action, _tabId) {
  if (action.type === "browsing_data_remove") {
    const since = action.since || 0;
    const types = {};
    const requested = action.types || ["cache"];
    for (const t of requested) {
      if (t === "cache")
        types.cache = true;
      if (t === "cookies")
        types.cookies = true;
      if (t === "history")
        types.history = true;
      if (t === "formData")
        types.formData = true;
      if (t === "downloads")
        types.downloads = true;
      if (t === "localStorage")
        types.localStorage = true;
      if (t === "indexedDB")
        types.indexedDB = true;
      if (t === "serviceWorkers")
        types.serviceWorkers = true;
      if (t === "passwords")
        types.passwords = true;
    }
    await chrome.browsingData.remove({ since }, types);
    return { success: true };
  }
  return { success: false, error: `unknown browsing data action: ${action.type}` };
}

// extension/src/background/capabilities/headers.ts
var HEADER_RULE_IDS = 100;
var SCOPED_FIRST_ID = 51;
var HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
var RESOURCE_TYPES = [
  "main_frame",
  "sub_frame",
  "stylesheet",
  "script",
  "image",
  "font",
  "xmlhttprequest",
  "ping",
  "media",
  "websocket",
  "other"
];
function requestHeaders(r) {
  return [{
    header: r.header,
    operation: r.operation === "remove" ? "remove" : "set",
    value: r.value
  }];
}
function handleHeaderActions(action, _tabId) {
  return withSessionRules(() => applyHeaderAction(action));
}
async function applyHeaderAction(action) {
  if (action.type === "headers_modify_scoped")
    return setScopedRules(action.domain, action.rules);
  if (action.type !== "headers_modify") {
    return { success: false, error: `unknown header action: ${action.type}` };
  }
  const rules = action.rules;
  if (!rules || rules.length === 0) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: Array.from({ length: HEADER_RULE_IDS }, (_, i) => i + 1)
    });
    return { success: true, data: "all header rules cleared" };
  }
  if (rules.length >= SCOPED_FIRST_ID) {
    let held;
    try {
      held = (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= SCOPED_FIRST_ID && r.id <= rules.length && r.condition.requestDomains?.length).length;
    } catch (err) {
      return { success: false, error: `could not check for header rules on single hosts before setting ${rules.length} rules; nothing was changed (${err.message})` };
    }
    if (held)
      return { success: false, error: `${held} header rules for single hosts would be replaced; nothing was changed (run 'interceptor headers clear' first)` };
  }
  const dnrRules = rules.map((r, i) => ({
    id: i + 1,
    priority: 1,
    action: { type: "modifyHeaders", requestHeaders: requestHeaders(r) },
    condition: { urlFilter: "*", resourceTypes: RESOURCE_TYPES }
  }));
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: dnrRules.map((r) => r.id),
    addRules: dnrRules
  });
  return { success: true };
}
async function setScopedRules(rawDomain, rawRules) {
  const domain = typeof rawDomain === "string" ? rawDomain.trim().toLowerCase() : "";
  if (!HOST.test(domain)) {
    return { success: false, error: "a scoped header rule needs a host name, such as api.example.com" };
  }
  const rules = Array.isArray(rawRules) ? rawRules : [];
  if (rules.length === 0) {
    return { success: false, error: "a scoped header action needs a rule; nothing was changed ('interceptor headers clear' removes every header rule)" };
  }
  for (const r of rules) {
    if (typeof r?.header !== "string" || !r.header.trim())
      return { success: false, error: "a header rule needs a header name; nothing was changed" };
    if (r.operation !== "remove" && typeof r.value !== "string")
      return { success: false, error: `a header rule that sets ${r.header} needs a value; nothing was changed` };
  }
  try {
    const existing = (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 1 && r.id <= HEADER_RULE_IDS);
    const free = HEADER_RULE_IDS - SCOPED_FIRST_ID + 1;
    const used = new Set(existing.map((r) => r.id));
    const removeRuleIds = [];
    const addRules = [];
    for (const r of rules) {
      const header = r.header.trim().toLowerCase();
      const same = existing.find((e) => e.condition.requestDomains?.length === 1 && e.condition.requestDomains[0] === domain && e.action.requestHeaders?.[0]?.header.toLowerCase() === header && !addRules.some((a) => a.id === e.id));
      let id = same?.id;
      for (let i = HEADER_RULE_IDS;id === undefined && i >= SCOPED_FIRST_ID; i--)
        if (!used.has(i))
          id = i;
      if (id === undefined)
        return { success: false, error: `${free} header rules for single hosts are already set; nothing was changed (run 'interceptor headers clear' first)` };
      used.add(id);
      if (same)
        removeRuleIds.push(id);
      addRules.push({
        id,
        priority: 2,
        action: { type: "modifyHeaders", requestHeaders: requestHeaders({ ...r, header: r.header.trim() }) },
        condition: { requestDomains: [domain], resourceTypes: RESOURCE_TYPES }
      });
    }
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (err) {
    return { success: false, error: `this browser could not scope a header rule to ${domain}; no rule was set (${err.message})` };
  }
  return { success: true, data: `header rule set for ${domain} and its subdomains` };
}

// extension/src/background/capabilities/evaluate.ts
var CSP_BYPASS_RULE_ID = 910000;
function isTrustedTypesError(error) {
  if (!error)
    return false;
  return /Trusted Type assignment requirements|TrustedScript|TrustedTypePolicyFactory|require-trusted-types-for/i.test(error);
}
function isCspUnsafeEvalError(error) {
  if (!error)
    return false;
  if (isTrustedTypesError(error))
    return false;
  return /content security policy|script-src|unsafe-eval/i.test(error) && /eval|evaluating a string|string as javascript/i.test(error);
}
function isCspEvalError(error) {
  if (!error)
    return false;
  return isTrustedTypesError(error) || isCspUnsafeEvalError(error);
}
function buildCspBypassRule(tabIds) {
  return {
    id: CSP_BYPASS_RULE_ID,
    priority: 10,
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { header: "content-security-policy", operation: "remove" },
        { header: "content-security-policy-report-only", operation: "remove" }
      ]
    },
    condition: {
      tabIds,
      resourceTypes: ["main_frame", "sub_frame"]
    }
  };
}
var USER_SCRIPT_CLONE = `const __c=v=>{if(v==null)return v;const t=typeof v;if(t==="string"||t==="number"||t==="boolean")return v;if(t==="bigint")return v.toString();try{return JSON.parse(JSON.stringify(v))}catch{try{return String(v)}catch{return null}}};`;
var USER_SCRIPT_CATCH = `catch(e){return{__ik:1,ok:false,error:String(e&&e.message||e)}}`;
var USER_SCRIPT_RAN_KEY = `${CH.act}.r`;
var ACT_MARK = `try{document.dispatchEvent(new CustomEvent(${JSON.stringify(CH.act)}))}catch(e){}`;
function userScriptForms(code, nonce, mark = "") {
  const key = `Symbol.for(${JSON.stringify(USER_SCRIPT_RAN_KEY)})`;
  return {
    expression: `(async()=>{${mark}${USER_SCRIPT_CLONE}try{return{__ik:1,ok:true,value:__c(await (async()=>(
${code}
))())}}${USER_SCRIPT_CATCH}})()`,
    statement: `${mark}globalThis[${key}]=${JSON.stringify(nonce)};try{
${code}
}catch(e){({__ik:1,ok:false,error:String(e&&e.message||e)})}`,
    probe: `(()=>{const k=${key};const r=globalThis[k];delete globalThis[k];return r===${JSON.stringify(nonce)}})()`,
    asyncBody: `(async()=>{${mark}${USER_SCRIPT_CLONE}try{
${code}
;return{__ik:1,ok:true}}${USER_SCRIPT_CATCH}})()`
  };
}
var USER_SCRIPT_SYNTAX_ERROR = "SyntaxError: the code did not parse as an expression or as statements (or returned a value the browser could not serialize). Check quoting; multi-statement code that needs await should end with `return <value>`.";
function unwrapUserScriptResult(raw) {
  const r = raw;
  if (r && typeof r === "object" && r.__ik === 1) {
    return r.ok ? { success: true, data: r.value } : { success: false, error: r.error ?? "eval failed" };
  }
  return { success: true, data: raw };
}
async function executeWithUserScripts(tabId, world, code, frameId) {
  try {
    if (!chrome.userScripts || typeof chrome.userScripts.execute !== "function") {
      return { available: false, reason: "chrome.userScripts.execute is unavailable (check Allow User Scripts and browser support)" };
    }
    const forms = userScriptForms(code, crypto.randomUUID(), world === "MAIN" ? ACT_MARK : "");
    const run = async (js) => {
      const results = await chrome.userScripts.execute({
        target: { tabId, ...frameId !== undefined ? { frameIds: [frameId] } : {} },
        js: [{ code: js }],
        world
      });
      return frameId === undefined ? results[0] : results.find((r) => r.frameId === frameId) ?? (results.length === 1 && results[0]?.frameId === undefined ? results[0] : undefined);
    };
    const settled = (first) => {
      if (!first)
        return { available: true, result: { success: false, error: `no result for frame ${frameId ?? 0}` } };
      if (first.error)
        return { available: true, result: { success: false, error: first.error } };
      return;
    };
    let first = await run(forms.expression);
    let done = settled(first);
    if (done)
      return done;
    if (first.result !== undefined && first.result !== null)
      return { available: true, result: unwrapUserScriptResult(first.result) };
    first = await run(forms.statement);
    done = settled(first);
    if (done)
      return done;
    if (first.result !== undefined && first.result !== null)
      return { available: true, result: unwrapUserScriptResult(first.result) };
    const ran = await run(forms.probe);
    if (ran?.result === true)
      return { available: true, result: { success: true, data: first.result } };
    first = await run(forms.asyncBody);
    done = settled(first);
    if (done)
      return done;
    if (first.result !== undefined && first.result !== null)
      return { available: true, result: unwrapUserScriptResult(first.result) };
    return { available: true, result: { success: false, error: USER_SCRIPT_SYNTAX_ERROR } };
  } catch (err) {
    const message = err.message || String(err);
    if (/userScripts|Developer mode|Allow User Scripts|permission|undefined/i.test(message)) {
      return { available: false, reason: message };
    }
    return { available: true, result: { success: false, error: message } };
  }
}
async function executeEval(tabId, world, code, frameId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, ...frameId !== undefined ? { frameIds: [frameId] } : {} },
    world,
    args: [code, CH.ttPolicy, TT_POLICY_NAME, world === "MAIN" ? CH.act : ""],
    func: async (c, ttEvent, ttName, actEvent) => {
      function clone(v) {
        if (v === null || v === undefined)
          return v;
        const t = typeof v;
        if (t === "string" || t === "number" || t === "boolean")
          return v;
        if (t === "bigint")
          return v.toString();
        try {
          return JSON.parse(JSON.stringify(v));
        } catch {
          try {
            return String(v);
          } catch {
            return null;
          }
        }
      }
      try {
        if (actEvent) {
          try {
            document.dispatchEvent(new CustomEvent(actEvent));
          } catch {}
        }
        const w = window;
        let source = c;
        if (w.trustedTypes) {
          const ask = { name: ttName };
          try {
            document.dispatchEvent(new CustomEvent(ttEvent, { detail: ask }));
          } catch {}
          let policy = ask.policy;
          if (!policy && !ask.answered) {
            try {
              policy = w.trustedTypes.createPolicy(ttName, { createScript: (s) => s });
            } catch {
              try {
                policy = w.trustedTypes.createPolicy(ttName + "-" + Date.now(), { createScript: (s) => s });
              } catch {}
            }
          }
          if (policy)
            source = policy.createScript(c);
        }
        let r = (0, eval)(source);
        if (r && typeof r.then === "function") {
          r = await r;
        }
        return { success: true, data: clone(r) };
      } catch (e) {
        return { success: false, error: e?.message || String(e) };
      }
    }
  });
  const first = frameId === undefined ? results[0] : results.find((r) => r.frameId === frameId) ?? (results.length === 1 && results[0]?.frameId === undefined ? results[0] : undefined);
  return first?.result ?? { success: false, error: `no result for frame ${frameId ?? 0}` };
}
function installCspBypassForTab(tabId) {
  return withSessionRules(async () => {
    const dnr = chrome.declarativeNetRequest;
    const rules = typeof dnr.getSessionRules === "function" ? await dnr.getSessionRules() : [];
    const tabIds = rules.find((rule) => rule.id === CSP_BYPASS_RULE_ID)?.condition?.tabIds ?? [];
    if (tabIds.includes(tabId))
      return;
    const rule = buildCspBypassRule([...tabIds, tabId]);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [rule.id],
      addRules: [rule]
    });
  });
}
async function reloadTabForCspRetry(tabId) {
  await chrome.tabs.reload(tabId, { bypassCache: true });
  await waitForTabLoad(tabId, 15000);
}
async function runWithCspStripBypass(tabId, world, run) {
  const first = await run(tabId, world);
  if (first.success || world !== "MAIN") {
    return first;
  }
  if (!isCspUnsafeEvalError(first.error) && !isTrustedTypesError(first.error)) {
    return first;
  }
  if (!tabScopedSessionRulesSupported()) {
    return { ...first, error: `${first.error} The CSP retry is unavailable in Safari.` };
  }
  try {
    await installCspBypassForTab(tabId);
    await reloadTabForCspRetry(tabId);
  } catch (err) {
    return {
      success: false,
      error: `MAIN-world eval hit page CSP and automatic CSP bypass setup failed: ${err.message}`,
      data: { originalError: first.error, cspBypassAttempted: false }
    };
  }
  let retried;
  try {
    retried = await run(tabId, "MAIN");
  } catch (err) {
    retried = { success: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (retried.success) {
    return {
      ...retried,
      warning: "page CSP refused MAIN-world eval, so the tab was reloaded with its CSP header stripped, and any in-page state (open conversations, unsaved form input, in-memory app state) was discarded. Re-run with 'interceptor eval --no-reload' to get the CSP error instead of a reloaded tab.",
      data: {
        value: retried.data,
        cspBypassApplied: true,
        originalError: first.error
      }
    };
  }
  return {
    success: false,
    error: retried.error || first.error || "MAIN-world eval failed after CSP bypass retry",
    warning: "the tab was reloaded to strip its CSP header and the retry still failed, so in-page state was discarded for nothing. Use 'interceptor eval --no-reload' on pages whose state matters.",
    data: {
      originalError: first.error,
      cspBypassApplied: true
    }
  };
}
async function handleEvaluateActions(action, tabId) {
  if (action.type !== "evaluate") {
    return { success: false, error: `unknown evaluate action: ${action.type}` };
  }
  const code = action.code;
  const frameId = action.frameId;
  if (frameId !== undefined && (!Number.isSafeInteger(frameId) || frameId < 0)) {
    return { success: false, error: "frameId must be a non-negative safe integer" };
  }
  if (typeof code !== "string" || !code.trim())
    return { success: false, error: "evaluate requires JavaScript code" };
  const world = action.world === "ISOLATED" ? "ISOLATED" : "MAIN";
  const initialUserScriptWorld = world === "MAIN" ? "MAIN" : "USER_SCRIPT";
  const userScriptAttempt = await executeWithUserScripts(tabId, initialUserScriptWorld, code, frameId);
  if (userScriptAttempt.available && (world !== "MAIN" || !isCspEvalError(userScriptAttempt.result?.error))) {
    return userScriptAttempt.result ?? { success: false, error: "no result" };
  }
  try {
    const result = action.noCspReload === true ? await executeEval(tabId, world, code, frameId) : await runWithCspStripBypass(tabId, world, (t, w) => executeEval(t, w, code, frameId));
    if (!result.success && world === "ISOLATED" && isCspEvalError(result.error)) {
      return {
        success: false,
        error: `Isolated eval is unavailable: ${userScriptAttempt.reason ?? "the userScripts execution failed"}. Enable Allow User Scripts for this extension and reload it, or explicitly use eval --main for page-world access.`,
        data: { originalError: result.error, requestedWorld: world, userScriptsAvailable: userScriptAttempt.available }
      };
    }
    return result;
  } catch (err) {
    return { success: false, error: `eval in frame ${frameId ?? 0} failed: ${err.message}` };
  }
}

// extension/src/background/ws-endpoint.ts
var DEFAULT_WS_PORT = 19222;
var wsPort = DEFAULT_WS_PORT;
var listeners = new Set;
function wsEndpoint() {
  return `ws://127.0.0.1:${wsPort}`;
}
function adoptWsPort(port) {
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 || port === wsPort)
    return false;
  wsPort = port;
  try {
    chrome.storage?.session?.set({ wsPort: port });
  } catch {}
  for (const fn of listeners)
    fn(port);
  return true;
}
var proof;
var proofSettled = false;
var waiting = new Set;
function adoptProof(value) {
  const next = typeof value === "string" ? value : undefined;
  if (next !== proof)
    try {
      chrome.storage?.session?.set({ browserProof: next ?? null });
    } catch {}
  proof = next;
  settleProof();
  return next;
}
function settleProof() {
  proofSettled = true;
  for (const go of waiting)
    go();
  waiting.clear();
}
function doubtProof() {
  proofSettled = false;
}
async function currentProof(waitMs) {
  if (!proofSettled && waitMs > 0)
    await new Promise((go) => {
      waiting.add(go);
      setTimeout(go, waitMs);
    });
  return proof;
}
function onWsPortChange(fn) {
  listeners.add(fn);
}
function restoreWsPort() {
  try {
    chrome.storage?.session?.get(["wsPort", "browserProof"]).then((v) => {
      adoptWsPort(v?.wsPort);
      if (proofSettled || typeof v?.browserProof !== "string")
        return;
      proof = v.browserProof;
      settleProof();
    }).catch(() => {});
  } catch {}
}

// extension/src/background/capabilities/binary-sink.ts
var DEFAULT_CHUNK_SIZE = 1024 * 1024;
async function executeNormalize(tabId, world, code) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    args: [code, CH.ttPolicy, SINK_TT_POLICY_NAME],
    func: async (sourceCode, ttEvent, ttName) => {
      async function normalize(value) {
        if (value && typeof value.then === "function") {
          value = await value;
        }
        if (value instanceof Blob) {
          return {
            url: URL.createObjectURL(value),
            size: value.size,
            mime: value.type || "application/octet-stream",
            kind: value instanceof File ? "file" : "blob",
            created: true
          };
        }
        if (value instanceof ArrayBuffer) {
          const blob = new Blob([value], { type: "application/octet-stream" });
          return {
            url: URL.createObjectURL(blob),
            size: blob.size,
            mime: blob.type,
            kind: "arraybuffer",
            created: true
          };
        }
        if (ArrayBuffer.isView(value)) {
          const source = value;
          const bytes = new Uint8Array(source.byteLength);
          bytes.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
          const blob = new Blob([bytes.buffer], { type: "application/octet-stream" });
          return {
            url: URL.createObjectURL(blob),
            size: blob.size,
            mime: blob.type,
            kind: "arraybuffer-view",
            created: true
          };
        }
        if (typeof value === "string") {
          if (value.startsWith("blob:")) {
            return {
              url: value,
              size: -1,
              mime: "application/octet-stream",
              kind: "blob-url",
              created: false
            };
          }
          const blob = new Blob([value], { type: "text/plain;charset=utf-8" });
          return {
            url: URL.createObjectURL(blob),
            size: blob.size,
            mime: blob.type,
            kind: "text",
            created: true
          };
        }
        if (value && typeof value === "object") {
          const record = value;
          const candidate = record.url ?? record.blobUrl ?? record.href;
          if (typeof candidate === "string" && candidate.startsWith("blob:")) {
            return {
              url: candidate,
              size: typeof record.size === "number" ? record.size : -1,
              mime: typeof record.type === "string" ? record.type : "application/octet-stream",
              kind: "blob-url-object",
              created: false
            };
          }
        }
        throw new Error("expression must return Blob, File, ArrayBuffer, typed array, string, or blob: URL");
      }
      try {
        const w = window;
        let evalSource = sourceCode;
        if (w.trustedTypes) {
          const ask = { name: ttName };
          try {
            document.dispatchEvent(new CustomEvent(ttEvent, { detail: ask }));
          } catch {}
          const policy = ask.policy ?? (ask.answered ? undefined : w.trustedTypes.createPolicy(ttName, { createScript: (s) => s }));
          if (policy)
            evalSource = policy.createScript(sourceCode);
        }
        const value = (0, eval)(evalSource);
        return { success: true, data: await normalize(value) };
      } catch (err) {
        return { success: false, error: err.message || String(err) };
      }
    }
  });
  return results[0]?.result ?? { success: false, error: "no result" };
}
var ISOLATED_SAVE_UNAVAILABLE = "save --isolated cannot run on this browser: the extension's isolated world blocks running an expression string there (extension policy, not the page). Run the same command without --isolated, which uses the page world: interceptor save --out <path> '<expr>'";
async function prepareByteSource(tabId, code, world) {
  const evalResult = await runWithCspStripBypass(tabId, world, (t, w) => executeNormalize(t, w, code));
  if (!evalResult.success && world === "ISOLATED" && isCspEvalError(evalResult.error)) {
    return { success: false, error: ISOLATED_SAVE_UNAVAILABLE, data: { originalError: evalResult.error, requestedWorld: world } };
  }
  if (!evalResult.success)
    return evalResult;
  let descriptor = evalResult.data;
  if (descriptor && typeof descriptor === "object" && !("url" in descriptor) && "value" in descriptor) {
    descriptor = descriptor.value;
  }
  if (!descriptor || typeof descriptor !== "object" || typeof descriptor.url !== "string") {
    return { success: false, error: "byte source normalization returned no blob URL" };
  }
  return { success: true, data: descriptor, ...evalResult.warning ? { warning: evalResult.warning } : {} };
}
async function cleanupByteSource(tabId, source, world) {
  if (!source.created)
    return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world,
      args: [source.url],
      func: (url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      }
    });
  } catch {}
}
async function stageByteSource(tabId, source) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    args: [source.url],
    func: async (url) => {
      const response = await fetch(url);
      if (!response.ok && !url.startsWith("blob:")) {
        throw new Error(`source fetch failed: ${response.status} ${response.statusText}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const key = "__interceptor_binary_sink_" + crypto.randomUUID().replace(/-/g, "");
      globalThis[key] = bytes;
      return { key, bytes: bytes.byteLength };
    }
  });
  const result = results[0]?.result;
  if (!result?.key || typeof result.bytes !== "number") {
    throw new Error("failed to stage byte source");
  }
  return result;
}
async function cleanupStagedByteSource(tabId, staged) {
  if (!staged)
    return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "ISOLATED",
      args: [staged.key],
      func: (key) => {
        try {
          delete globalThis[key];
        } catch {}
      }
    });
  } catch {}
}
async function readStagedChunk(tabId, key, offset, length) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    args: [key, offset, length],
    func: (sourceKey, start, count) => {
      const bytes = globalThis[sourceKey];
      if (!bytes)
        throw new Error("staged bytes not found");
      const end = Math.min(start + count, bytes.byteLength);
      const slice = bytes.subarray(start, end);
      let binary = "";
      const block = 32768;
      for (let i = 0;i < slice.byteLength; i += block) {
        binary += String.fromCharCode(...slice.subarray(i, Math.min(i + block, slice.byteLength)));
      }
      return btoa(binary);
    }
  });
  const b64 = results[0]?.result;
  if (typeof b64 !== "string")
    throw new Error("failed to read staged chunk");
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0;i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function connectSinkSocket() {
  const WS_URL = wsEndpoint();
  const MAGIC = new Uint8Array([73, 66, 83, 49]);
  const encoder = new TextEncoder;
  const sinkId = crypto.randomUUID();
  const pending = new Map;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    ws.binaryType = "arraybuffer";
    const timer = setTimeout(() => reject(new Error("binary sink websocket open timeout")), 1e4);
    ws.onopen = () => {
      clearTimeout(timer);
      const request = (payload) => {
        const id = crypto.randomUUID();
        payload.id = id;
        return new Promise((reqResolve, reqReject) => {
          pending.set(id, { resolve: reqResolve, reject: reqReject });
          ws.send(JSON.stringify(payload));
        });
      };
      const waitForBackpressure = async () => {
        while (ws.bufferedAmount > 16 * 1024 * 1024)
          await wait(5);
      };
      const sendChunk = async (seq, bytes) => {
        const header = encoder.encode(JSON.stringify({ sinkId, seq }));
        const frame = new Uint8Array(8 + header.byteLength + bytes.byteLength);
        frame.set(MAGIC, 0);
        new DataView(frame.buffer).setUint32(4, header.byteLength, true);
        frame.set(header, 8);
        frame.set(bytes, 8 + header.byteLength);
        ws.send(frame);
        await waitForBackpressure();
      };
      resolve({
        ws,
        sinkId,
        request,
        sendChunk,
        close: () => ws.close()
      });
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("binary sink websocket failed"));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string")
        return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message.id || !pending.has(message.id))
        return;
      const callbacks = pending.get(message.id);
      pending.delete(message.id);
      callbacks.resolve(message);
    };
    ws.onclose = () => {
      for (const callbacks of pending.values()) {
        callbacks.reject(new Error("binary sink websocket closed"));
      }
      pending.clear();
    };
  });
}
async function streamByteSource(tabId, source, out, chunkSize) {
  let staged = null;
  let socket = null;
  let seq = 0;
  let streamed = 0;
  try {
    staged = await stageByteSource(tabId, source);
    socket = await connectSinkSocket();
    const open = await socket.request({
      type: "binary_sink_open",
      sinkId: socket.sinkId,
      path: out,
      expectedBytes: staged.bytes,
      mime: source.mime,
      sourceUrl: source.url
    });
    if (!open.result?.success)
      throw new Error(open.result?.error || "binary sink open failed");
    for (let offset = 0;offset < staged.bytes; offset += chunkSize) {
      const bytes = await readStagedChunk(tabId, staged.key, offset, chunkSize);
      if (bytes.byteLength === 0)
        continue;
      await socket.sendChunk(seq++, bytes);
      streamed += bytes.byteLength;
    }
    while (socket.ws.bufferedAmount > 0)
      await wait(5);
    const close = await socket.request({ type: "binary_sink_close", sinkId: socket.sinkId });
    if (!close.result?.success)
      throw new Error(close.result?.error || "binary sink close failed");
    return {
      success: true,
      data: {
        ...close.result.data || {},
        sourceKind: source.kind,
        sourceMime: source.mime,
        sourceBytes: source.size,
        stagedBytes: staged.bytes,
        streamedBytes: streamed,
        chunks: seq
      }
    };
  } catch (err) {
    if (socket) {
      try {
        await socket.request({ type: "binary_sink_abort", sinkId: socket.sinkId, reason: err.message || String(err) });
      } catch {}
    }
    return { success: false, error: err.message || String(err) };
  } finally {
    if (socket)
      socket.close();
    await cleanupStagedByteSource(tabId, staged);
  }
}
async function handleBinarySinkActions(action, tabId) {
  if (action.type !== "binary_sink_save") {
    return { success: false, error: `unknown binary-sink action: ${action.type}` };
  }
  const code = action.code;
  const out = action.out;
  const world = action.world === "ISOLATED" ? "ISOLATED" : "MAIN";
  const chunkSize = typeof action.chunkSize === "number" && action.chunkSize > 0 ? Math.floor(action.chunkSize) : DEFAULT_CHUNK_SIZE;
  if (!out)
    return { success: false, error: "missing output path" };
  if (!code)
    return { success: false, error: "missing expression" };
  const prepared = await prepareByteSource(tabId, code, world);
  if (!prepared.success)
    return prepared;
  const source = prepared.data;
  try {
    const result = await streamByteSource(tabId, source, out, chunkSize);
    return prepared.warning ? { ...result, warning: prepared.warning } : result;
  } finally {
    await cleanupByteSource(tabId, source, world);
  }
}

// extension/src/background/capabilities/style.ts
var handleStore = new Map;
function randomHandle() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return "s_" + crypto.randomUUID();
    }
  } catch {}
  return "s_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
function dropHandlesForTab(tabId) {
  for (const [handle, rec] of handleStore) {
    if (rec.tabId === tabId)
      handleStore.delete(handle);
  }
}
var listenerRegistered = false;
function ensureTabCloseListener() {
  if (listenerRegistered)
    return;
  try {
    chrome.tabs.onRemoved.addListener((tabId) => dropHandlesForTab(tabId));
    listenerRegistered = true;
  } catch {}
}
async function handleStyleInject(action, tabId) {
  ensureTabCloseListener();
  const css = action.css;
  if (typeof css !== "string" || !css.trim()) {
    return { success: false, error: "style_inject requires a non-empty 'css' string" };
  }
  const originRaw = action.origin || "USER";
  const origin = originRaw === "AUTHOR" ? "AUTHOR" : "USER";
  const frameIdsArg = action.frameIds;
  const allFrames = action.allFrames === true || !frameIdsArg && action.allFrames !== false;
  const target = frameIdsArg && frameIdsArg.length ? { tabId, frameIds: frameIdsArg } : { tabId, allFrames };
  try {
    await chrome.scripting.insertCSS({
      target,
      css,
      origin
    });
  } catch (err) {
    return { success: false, error: err.message || String(err) };
  }
  const handle = randomHandle();
  handleStore.set(handle, {
    tabId,
    frameIds: frameIdsArg,
    allFrames,
    css,
    origin
  });
  let frames = [];
  if (frameIdsArg && frameIdsArg.length)
    frames = [...frameIdsArg];
  else if (allFrames) {
    try {
      const list = await chrome.webNavigation.getAllFrames({ tabId });
      frames = list?.map((f) => f.frameId) ?? [];
    } catch {
      frames = [];
    }
  } else {
    frames = [0];
  }
  return { success: true, data: { handle, frames }, tabId };
}
async function handleStyleRemove(action, tabId) {
  const handle = action.handle;
  if (!handle)
    return { success: false, error: "style_remove requires 'handle'" };
  const rec = handleStore.get(handle);
  if (!rec) {
    return { success: true, data: { removed: false, reason: "unknown or already-removed handle" }, tabId };
  }
  const target = rec.frameIds && rec.frameIds.length ? { tabId: rec.tabId, frameIds: rec.frameIds } : { tabId: rec.tabId, allFrames: rec.allFrames };
  try {
    await chrome.scripting.removeCSS({
      target,
      css: rec.css,
      origin: rec.origin
    });
  } catch (err) {
    handleStore.delete(handle);
    return {
      success: true,
      data: {
        removed: false,
        reason: `removeCSS threw (tab may be closed): ${err.message}`
      },
      tabId
    };
  }
  handleStore.delete(handle);
  return { success: true, data: { removed: true }, tabId };
}
async function handleStyleActions(action, tabId) {
  if (action.type === "style_inject")
    return handleStyleInject(action, tabId);
  if (action.type === "style_remove")
    return handleStyleRemove(action, tabId);
  return { success: false, error: `unknown style action: ${action.type}` };
}

// extension/src/background/capabilities/frames.ts
async function handleFrameActions(action, tabId, sendFrame = sendToContentScript) {
  if (action.type === "frames_list") {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    return {
      success: true,
      data: frames?.map((f) => ({ frameId: f.frameId, url: f.url, parentFrameId: f.parentFrameId }))
    };
  }
  if (action.type === "frames_read_tree") {
    const depth = action.depth || 15;
    const filter = action.filter || "interactive";
    const maxChars = action.maxChars || 50000;
    const includeStyle = action.includeStyle === true;
    const treeFormat = action.treeFormat === "compact" ? "compact" : "verbose";
    const includeText = action.includeText === true;
    const targetFrameId = typeof action.frameId === "number" ? action.frameId : undefined;
    const targetIndex = typeof action.index === "number" ? action.index : undefined;
    const targetRef = typeof action.ref === "string" ? action.ref : undefined;
    let frames;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId }) || undefined;
    } catch (err) {
      return { success: false, error: `getAllFrames failed: ${err.message}` };
    }
    if (!frames || !frames.length) {
      return { success: true, data: { frames: [] }, tabId };
    }
    const frameList = targetFrameId === undefined ? frames : frames.filter((frame) => frame.frameId === targetFrameId);
    const results = await Promise.all(frameList.map(async (f) => {
      const entry = {
        frameId: f.frameId,
        parentFrameId: f.parentFrameId,
        url: f.url
      };
      try {
        const treeAction = {
          type: "get_a11y_tree",
          depth,
          filter,
          maxChars,
          includeStyle,
          frameId: f.frameId
        };
        if (targetIndex !== undefined)
          treeAction.index = targetIndex;
        if (targetRef)
          treeAction.ref = targetRef;
        if (action.viewport === true)
          treeAction.viewport = true;
        const treeResp = await sendFrame(tabId, treeAction, f.frameId);
        if (!treeResp.success) {
          entry.opaque = true;
          entry.error = treeResp.error || "unreachable frame";
        } else {
          const raw = typeof treeResp.data === "string" ? treeResp.data : "";
          entry.tree = f.frameId === 0 ? raw : raw.replace(/\[e(\d+)\]/g, `[e${f.frameId}_$1]`);
        }
        if (includeText) {
          const textAction = { type: "extract_text", frameId: f.frameId };
          if (targetIndex !== undefined)
            textAction.index = targetIndex;
          if (targetRef)
            textAction.ref = targetRef;
          const textResp = await sendFrame(tabId, textAction, f.frameId);
          if (textResp.success && typeof textResp.data === "string") {
            entry.text = textResp.data;
          }
        }
      } catch (err) {
        entry.opaque = true;
        entry.error = err.message || "injection failed";
      }
      return entry;
    }));
    return { success: true, data: { frames: results }, tabId };
  }
  if (action.type === "frames_find") {
    const query = String(action.query || "").trim();
    if (!query)
      return { success: false, error: "find requires a non-empty query" };
    const limit = typeof action.limit === "number" ? Math.max(0, Math.floor(action.limit)) : 10;
    const role = typeof action.role === "string" ? action.role : "";
    const mode = role ? "elements" : action.mode === "text" || action.mode === "elements" ? action.mode : "hybrid";
    let frames;
    try {
      frames = await chrome.webNavigation.getAllFrames({ tabId }) || undefined;
    } catch (err) {
      return { success: false, error: `getAllFrames failed: ${err.message}` };
    }
    if (!frames?.length) {
      const data = { query, mode, frames: [] };
      if (mode !== "elements") {
        data.text = {
          total: 0,
          returned: 0,
          truncated: false,
          scannedCharacters: 0,
          scanTruncated: false,
          matches: []
        };
      }
      if (mode !== "text") {
        data.elements = { total: 0, returned: 0, truncated: false, matches: [] };
      }
      return { success: true, data, tabId };
    }
    const perFrameResults = await Promise.all(frames.map(async (frame) => {
      const frameMeta = {
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        url: frame.url
      };
      const result = {
        frameMeta,
        textMatches: [],
        elementMatches: [],
        textTotal: 0,
        elementTotal: 0,
        scannedCharacters: 0,
        scanTruncated: false
      };
      try {
        const response = await sendFrame(tabId, {
          type: "find_element",
          query,
          role,
          mode,
          limit,
          frameId: frame.frameId
        }, frame.frameId);
        if (!response.success || !response.data || typeof response.data !== "object") {
          frameMeta.opaque = true;
          frameMeta.error = response.error || "unreachable frame";
          return result;
        }
        const data = response.data;
        if (data.text) {
          result.textTotal = data.text.total;
          result.scannedCharacters = data.text.scannedCharacters || 0;
          result.scanTruncated = data.text.scanTruncated === true;
          result.textMatches = data.text.matches.map((match) => ({ ...match, frameId: frame.frameId }));
        }
        if (data.elements) {
          result.elementTotal = data.elements.total;
          for (const match of data.elements.matches) {
            const refId = frame.frameId === 0 ? match.refId : match.refId.replace(/^e(\d+)$/, `e${frame.frameId}_$1`);
            result.elementMatches.push({ ...match, refId, frameId: frame.frameId });
          }
        }
      } catch (err) {
        frameMeta.opaque = true;
        frameMeta.error = err.message || "injection failed";
      }
      return result;
    }));
    const frameResults = perFrameResults.map((result) => result.frameMeta);
    const textMatches = [];
    const elementMatches = [];
    let textTotal = 0;
    let elementTotal = 0;
    let scannedCharacters = 0;
    let scanTruncated = false;
    for (const result of perFrameResults) {
      textTotal += result.textTotal;
      elementTotal += result.elementTotal;
      scannedCharacters += result.scannedCharacters;
      scanTruncated ||= result.scanTruncated;
      textMatches.push(...result.textMatches);
      elementMatches.push(...result.elementMatches);
    }
    const data = { query, mode, frames: frameResults };
    if (mode !== "elements") {
      const matches = textMatches.slice(0, limit);
      data.text = {
        total: textTotal,
        returned: matches.length,
        truncated: textTotal > matches.length,
        scannedCharacters,
        scanTruncated,
        matches
      };
    }
    if (mode !== "text") {
      const matches = elementMatches.slice(0, limit);
      data.elements = {
        total: elementTotal,
        returned: matches.length,
        truncated: elementTotal > matches.length,
        matches
      };
    }
    return { success: true, data, tabId };
  }
  return { success: false, error: `unknown frame action: ${action.type}` };
}

// extension/src/content/sensitive.ts
var globals = globalThis;
var sensitiveElements = globals.__interceptor_sensitiveElements ??= new WeakSet;
var CREDENTIAL_AUTOCOMPLETE = new Set(["current-password", "new-password", "one-time-code"]);
var SECURE_MASK = "***SECURE***";
var NON_RENDERED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

// extension/src/background/ax-tree-format.ts
function formatAXTree(nodes) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const insideEditable = new Set;
  const markInside = (id) => {
    if (insideEditable.has(id))
      return;
    insideEditable.add(id);
    for (const child of byId.get(id)?.childIds || [])
      markInside(child);
  };
  for (const n of nodes) {
    if (!n.properties?.some((p) => p.name === "editable"))
      continue;
    for (const child of n.childIds || [])
      markInside(child);
    if (n.nodeId && n.name?.sources?.some((s) => s.type === "contents" && s.value && !s.superseded))
      insideEditable.add(n.nodeId);
  }
  return nodes.map((n) => {
    const role = String(n.role?.value || "");
    const name = String(n.name?.value || "");
    const nodeId = n.nodeId || "";
    return `[${nodeId}] ${role} "${name && insideEditable.has(nodeId) ? SECURE_MASK : name}"`;
  }).join(`
`);
}

// extension/src/background/capabilities/meta.ts
async function requestStoreUpdate(waitMs = 8000) {
  const runtime = chrome.runtime;
  const requestUpdateCheck = runtime.requestUpdateCheck;
  if (typeof requestUpdateCheck !== "function")
    return { updateCheck: "unavailable" };
  let result;
  try {
    result = await chromeCall((cb) => requestUpdateCheck.call(runtime, cb), (a, b) => typeof a === "string" ? { status: a, version: b?.version } : a);
  } catch (err) {
    return { updateCheck: `error: ${err.message || String(err)}` };
  }
  const onUpdateAvailable = runtime.onUpdateAvailable;
  if (result.status !== "update_available" || !onUpdateAvailable) {
    return { updateCheck: result.status, ...result.version ? { updateVersion: result.version } : {} };
  }
  const version = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      onUpdateAvailable.removeListener(cb);
      resolve(result.version);
    }, waitMs);
    const cb = (d) => {
      clearTimeout(timer);
      onUpdateAvailable.removeListener(cb);
      resolve(d.version);
    };
    onUpdateAvailable.addListener(cb);
  });
  return { updateCheck: "update_available", ...version ? { updateVersion: version } : {} };
}
async function handleMetaActions(action, tabId) {
  switch (action.type) {
    case "status": {
      let tabLifecycle;
      try {
        const resolved = await resolveTabLifecycle();
        tabLifecycle = { ...resolved.policy, source: resolved.source };
      } catch {}
      return {
        success: true,
        data: {
          connected: true,
          version: chrome.runtime.getManifest().version,
          ...tabLifecycle ? { tabLifecycle } : {}
        }
      };
    }
    case "reload_extension": {
      if (isSafariBuild()) {
        return { success: false, error: "Safari does not start the extension again after a reload, so nothing was reloaded. New extension code comes with the Interceptor Safari package: install it, then quit and reopen Safari" };
      }
      const installType = await detectInstallType();
      if (installType && installType !== "development") {
        const check = await requestStoreUpdate();
        setTimeout(() => chrome.runtime.reload(), 100);
        return { success: true, data: { installType, ...check, reloading: true } };
      }
      setTimeout(() => chrome.runtime.reload(), 100);
      return { success: true, data: "reloading in 100ms" };
    }
    case "context_set": {
      const name = typeof action.name === "string" ? action.name.trim() : "";
      if (!name)
        return { success: false, error: "context_set requires a nonempty name" };
      setTimeout(() => {
        chrome.storage.local.set({ contextId: name }).catch((err) => console.error("context_set failed:", err));
      }, 100);
      return { success: true, data: { contextId: name } };
    }
    case "capabilities": {
      const daemonConnected = activeTransport !== "none";
      const osInput = await extensionOsInputSupport(action.osInput);
      const hasDebugger = chrome.runtime.getManifest().permissions?.includes("debugger") ?? false;
      const hasUserScriptsPermission = chrome.runtime.getManifest().permissions?.includes("userScripts") ?? false;
      const debuggerActive = debuggerAttached.size > 0;
      let userScriptsApi = false;
      let userScriptsEnabled = false;
      let userScriptsError;
      try {
        userScriptsApi = !!chrome.userScripts;
        if (chrome.userScripts) {
          await chrome.userScripts.getScripts();
          userScriptsEnabled = true;
        }
      } catch (err) {
        userScriptsError = err.message || String(err);
      }
      return {
        success: true,
        data: {
          layers: {
            os_input: osInput.click.available && osInput.key.available && osInput.type.available,
            tabCapture: true,
            cdp_debugger: hasDebugger,
            debugger_active: debuggerActive
          },
          osInput,
          userScripts: {
            manifest_permission: hasUserScriptsPermission,
            api_present: userScriptsApi,
            enabled: userScriptsEnabled,
            ...userScriptsError ? { error: userScriptsError } : {}
          },
          daemon: daemonConnected,
          infoBannerHeight: debuggerActive ? 35 : 0
        }
      };
    }
    case "cdp_tree": {
      const depth = action.depth || undefined;
      const result = await cdpAttachActDetach(tabId, "Accessibility.getFullAXTree", depth ? { depth } : undefined);
      if (!result.success)
        return { success: false, error: result.error };
      const formatted = formatAXTree(result.data?.nodes || []);
      return { success: true, data: formatted || "empty tree" };
    }
    case "brand_set_tab_group": {
      const title = typeof action.title === "string" ? action.title.trim() : "";
      if (!title)
        return { success: false, error: "brand_set_tab_group requires a non-empty title" };
      const color = typeof action.color === "string" ? action.color : "cyan";
      await chrome.storage.local.set({ brandTabGroup: { title, color } });
      return { success: true, data: { brandTabGroup: { title, color } } };
    }
  }
  return { success: false, error: `unknown meta action: ${action.type}` };
}

// extension/src/net-log-budget.ts
var NET_LOG_BODY_BUDGET_BYTES = 8 * 1024 * 1024;
var NET_LOG_SINGLE_ENTRY_MAX_BYTES = 48 * 1024 * 1024;
var NET_LOG_REPLY_MAX_BYTES = 56 * 1024 * 1024;
var utf8 = /* @__PURE__ */ new TextEncoder;
function serializedBytes(value) {
  const entry = value;
  if (typeof entry?.body !== "string" || !entry.body)
    return utf8.encode(JSON.stringify(value)).byteLength;
  const text = entry.body;
  let size = utf8.encode(JSON.stringify({ ...entry, body: "" })).byteLength;
  if (size + text.length > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
    return Infinity;
  for (let i = 0;i < text.length; ) {
    let end = Math.min(i + 65536, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 55296 && last <= 56319)
      end--;
    size += utf8.encode(JSON.stringify(text.slice(i, end))).byteLength - 2;
    if (size > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
      return Infinity;
    i = end;
  }
  return size;
}
function budgetNetLogEntries(entries, budgetBytes = NET_LOG_BODY_BUDGET_BYTES, replyMaxBytes = NET_LOG_REPLY_MAX_BYTES) {
  const out = new Array(entries.length);
  let used = 0;
  let total = 0;
  let over = false;
  for (let i = entries.length - 1;i >= 0; i--) {
    const entry = entries[i];
    let kept = entry;
    let size = -1;
    if (!over) {
      size = serializedBytes(entry);
      used += size;
      if (used > budgetBytes) {
        over = true;
        if (i !== entries.length - 1 || size > NET_LOG_SINGLE_ENTRY_MAX_BYTES)
          size = -1;
      }
    }
    if (size < 0) {
      if (typeof entry.body === "string" && entry.body.length > 0)
        kept = { ...entry, body: "", truncated: true };
      size = serializedBytes(kept);
    }
    total += size;
    if (total > replyMaxBytes)
      return out.slice(i + 1);
    out[i] = kept;
  }
  return out;
}
// shared/net-capture.ts
var CAPTURE_CHUNK_BYTES = 256 * 1024;
var CAPTURE_MAX_BYTES = 128 * 1024 * 1024;
var CAPTURE_DEFAULT_BYTES = 64 * 1024 * 1024;
var CAPTURE_MAX_MS = 120000;
var NativeURL = URL;
var UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
var MIME_SELECTOR = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/(?:[a-z0-9][a-z0-9!#$&^_.+-]{0,126}|\*)$/i;
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a capture object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype)
    throw new Error("Expected a plain capture object");
  return value;
}
function checkFields(value, allowed) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error("Unexpected capture field");
}
function hostname(value) {
  const invalid = new Error("--domain requires an exact hostname without a scheme, port or path");
  if (typeof value !== "string" || /[\s\x00-\x1f\x7f\/\\@?#%*]/.test(value) || value.includes(":") && !value.endsWith("]"))
    throw invalid;
  let host;
  try {
    host = new NativeURL(`https://${value}`).hostname;
  } catch {
    throw invalid;
  }
  if (host.startsWith("["))
    return host;
  if (/^[0-9.]+$/.test(host) && host !== value)
    throw invalid;
  const name = host.replace(/\.$/, "");
  if (name.length > 253 || name.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw invalid;
  }
  return host;
}
function validateCaptureConfig(value) {
  const input = record(value);
  checkFields(input, ["filter", "domain", "mime", "maxBytes", "timeoutMs"]);
  const { filter, domain, mime, maxBytes, timeoutMs } = input;
  if (filter === undefined && domain === undefined && mime === undefined) {
    throw new Error("net capture requires at least one of --filter, --domain or --mime");
  }
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > CAPTURE_MAX_BYTES) {
    throw new Error(`--max-bytes requires an integer from 1 to ${CAPTURE_MAX_BYTES}`);
  }
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > CAPTURE_MAX_MS) {
    throw new Error(`--timeout requires an integer from 1 to ${CAPTURE_MAX_MS} milliseconds`);
  }
  const config = { maxBytes, timeoutMs };
  if (filter !== undefined) {
    if (typeof filter !== "string" || filter.length > 4096 || !filter.trim() || /[\x00-\x1f\x7f]/.test(filter)) {
      throw new Error("--filter requires a nonempty literal URL substring of at most 4096 characters");
    }
    if (/[^\x21-\x7e]|#/.test(filter)) {
      throw new Error("--filter uses the encoded response URL. Encode spaces and Unicode and omit the fragment.");
    }
    config.filter = filter;
  }
  if (domain !== undefined)
    config.domain = hostname(domain);
  if (mime !== undefined) {
    if (typeof mime !== "string" || !MIME_SELECTOR.test(mime))
      throw new Error("--mime requires type/subtype or type/*");
    config.mime = mime.toLowerCase();
  }
  return config;
}
function validateCaptureRequest(value) {
  const input = record(value);
  const { op, id } = input;
  if (typeof id !== "string" || !UUID_V4.test(id))
    throw new Error("Invalid capture UUID");
  switch (op) {
    case "start":
      checkFields(input, ["op", "id", "config"]);
      return { op, id, config: validateCaptureConfig(input.config) };
    case "read": {
      checkFields(input, ["op", "id", "offset"]);
      const { offset } = input;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > CAPTURE_MAX_BYTES) {
        throw new Error("Invalid capture read offset");
      }
      return { op, id, offset };
    }
    case "stop":
      checkFields(input, ["op", "id"]);
      return { op, id };
    default:
      throw new Error("Invalid capture operation");
  }
}

// extension/src/background/capabilities/passive-net.ts
var PAGE_COMM_CONFIG_KEY = "interceptor_page_comm_capture";
var PAGE_COMM_SCRIPT_ID = "interceptor-page-comm-capture";
async function savePageCommConfig(config) {
  await chrome.storage.local.set({ [PAGE_COMM_CONFIG_KEY]: config });
}
async function readPageCommConfig() {
  const stored = await chrome.storage.local.get(PAGE_COMM_CONFIG_KEY);
  const config = stored[PAGE_COMM_CONFIG_KEY];
  return {
    enabled: config?.enabled === true,
    patterns: Array.isArray(config?.patterns) && config.patterns.length > 0 ? config.patterns : ["<all_urls>"],
    persistAcrossSessions: config?.persistAcrossSessions === true,
    updatedAt: typeof config?.updatedAt === "number" ? config.updatedAt : 0
  };
}
async function registerPageCommScript(config) {
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [PAGE_COMM_SCRIPT_ID] });
  } catch {}
  if (!config.enabled)
    return;
  await chrome.scripting.registerContentScripts([{
    id: PAGE_COMM_SCRIPT_ID,
    js: ["inject-net.js"],
    matches: config.patterns.length > 0 ? config.patterns : ["<all_urls>"],
    runAt: "document_start",
    world: "MAIN",
    allFrames: true,
    matchOriginAsFallback: true,
    persistAcrossSessions: config.persistAcrossSessions
  }]);
}
async function injectPageCommNow(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["inject-net.js"],
      world: "MAIN",
      injectImmediately: true
    });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
function restorePageCommCaptureConfig() {
  readPageCommConfig().then((config) => config.enabled ? registerPageCommScript(config) : undefined).catch((err) => console.warn("failed to restore page communication capture config:", err.message));
}
async function handlePassiveNetActions(action, tabId) {
  switch (action.type) {
    case "net_capture": {
      if (action.frameId !== undefined || action.anyTab)
        return { success: false, error: "Capture requires a managed top-level tab" };
      try {
        const request = validateCaptureRequest(action.request);
        return await sendNetDirect(tabId, { type: "net_capture", request }, { retry: false });
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
    case "net_log": {
      const result = await sendNetAllFrames(tabId, {
        type: "get_net_log",
        filter: action.filter,
        since: action.since
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get passive net log" };
      let entries = result.data || [];
      const limit = action.limit || 100;
      entries = budgetNetLogEntries(entries.slice(-limit));
      return { success: true, data: entries };
    }
    case "page_comm_log": {
      const result = await sendNetAllFrames(tabId, {
        type: "get_page_comm_log",
        filter: action.filter,
        entryType: action.entryType,
        since: action.since,
        limit: action.limit
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get page communication log" };
      return { success: true, data: (result.data || []).slice(-(action.limit || 100)) };
    }
    case "page_comm_clear": {
      const result = await sendNetAllFrames(tabId, { type: "clear_page_comm_log" });
      return result.success ? { success: true, data: "page communication log cleared" } : { success: false, error: result.error || "failed to clear page communication log" };
    }
    case "page_comm_enable": {
      const patterns = Array.isArray(action.patterns) && action.patterns.length > 0 ? action.patterns : ["<all_urls>"];
      const config = {
        enabled: true,
        patterns,
        persistAcrossSessions: action.persistAcrossSessions === true,
        updatedAt: Date.now()
      };
      await savePageCommConfig(config);
      await registerPageCommScript(config);
      const injected = await injectPageCommNow(tabId);
      if (!injected.success) {
        return { success: false, error: injected.error || "failed to inject page communication capture script" };
      }
      if (action.reload === true) {
        await chrome.tabs.reload(tabId);
      }
      return {
        success: true,
        data: {
          enabled: true,
          tabId,
          patterns,
          reload: action.reload === true,
          mode: action.reload === true ? "from-start" : "attach-now",
          note: action.reload === true ? "capture is armed before reload; startup WebSockets are covered after navigation starts" : "attach-now captures future WebSocket, Beacon, and BroadcastChannel activity; existing WebSocket instances are not retroactively captured"
        }
      };
    }
    case "page_comm_disable": {
      const current = await readPageCommConfig();
      const config = {
        ...current,
        enabled: false,
        updatedAt: Date.now()
      };
      await savePageCommConfig(config);
      try {
        await chrome.scripting.unregisterContentScripts({ ids: [PAGE_COMM_SCRIPT_ID] });
      } catch {}
      return { success: true, data: { enabled: false } };
    }
    case "page_comm_status": {
      return { success: true, data: await readPageCommConfig() };
    }
    case "net_clear": {
      const result = await sendNetAllFrames(tabId, { type: "clear_net_log" });
      return result.success ? { success: true, data: "passive net log cleared" } : { success: false, error: result.error };
    }
    case "net_headers": {
      const result = await sendNetAllFrames(tabId, {
        type: "get_captured_headers",
        filter: action.filter
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get captured headers" };
      return { success: true, data: result.data };
    }
    case "sse_log": {
      const result = await sendNetAllFrames(tabId, {
        type: "get_sse_log",
        filter: action.filter,
        limit: action.limit
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get SSE log" };
      return { success: true, data: budgetNetLogEntries(result.data || [], NET_LOG_REPLY_MAX_BYTES) };
    }
    case "sse_streams": {
      const result = await sendNetAllFrames(tabId, {
        type: "get_sse_streams"
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get SSE streams" };
      return { success: true, data: result.data || [] };
    }
    case "sse_chunk": {
      const result = await sendNetDirect(tabId, {
        type: "get_sse_chunk",
        filter: action.filter,
        since: action.since,
        after: action.after,
        stream: action.stream
      });
      if (!result.success)
        return { success: false, error: result.error || "failed to get SSE chunk" };
      return { success: true, data: result.data };
    }
    case "set_net_overrides": {
      const result = await sendNetAllFrames(tabId, {
        type: "set_net_overrides",
        rules: action.rules
      });
      return result.success ? { success: true, data: { overrides: "set", ruleCount: Array.isArray(action.rules) ? action.rules.length : 0 } } : { success: false, error: result.error || "failed to set net overrides" };
    }
    case "clear_net_overrides": {
      const result = await sendNetAllFrames(tabId, {
        type: "clear_net_overrides"
      });
      return result.success ? { success: true, data: "net overrides cleared" } : { success: false, error: result.error || "failed to clear net overrides" };
    }
  }
  return { success: false, error: `unknown passive-net action: ${action.type}` };
}

// extension/src/background/capabilities/cdp-network-actions.ts
async function handleCdpNetworkActions(action, tabId) {
  switch (action.type) {
    case "network_intercept": {
      if (action.enabled === false) {
        await disableNetworkCapture(tabId);
        return { success: true, data: { enabled: false, captured: getNetworkLogs(tabId).length } };
      }
      const patterns = Array.isArray(action.patterns) ? action.patterns : [];
      await enableNetworkCapture(tabId, patterns);
      return { success: true, data: { enabled: true, patterns } };
    }
    case "network_log": {
      const since = action.since || 0;
      const limit = action.limit || 100;
      const logs = getNetworkLogs(tabId).filter((entry) => !since || entry.timestamp >= since).slice(-limit);
      return { success: true, data: logs };
    }
    case "network_override": {
      const rules = action.enabled === false ? [] : action.rules || [];
      networkOverrideConfigs.set(tabId, rules);
      await refreshFetchInterception(tabId);
      return { success: true, data: { enabled: rules.length > 0, ruleCount: rules.length, rules } };
    }
  }
  return { success: false, error: `unknown cdp-network action: ${action.type}` };
}

// extension/src/background/capabilities/monitor.ts
async function adoptChildTab(childTabId, openerTabId) {
  try {
    if (openerTabId !== undefined && chrome.tabGroups) {
      const opener = await chrome.tabs.get(openerTabId);
      if (opener.groupId !== -1 && await isTabInAnyManagedGroup(openerTabId)) {
        await chrome.tabs.group({ tabIds: childTabId, groupId: opener.groupId });
        return;
      }
    }
  } catch {}
  await addTabToInterceptorGroup(childTabId);
}
var FOCUS_SWITCH_GUARD_MS = 2000;
var sessions = new Map;
var activeSessionByTab = new Map;
var pendingChildTabs = new Map;
var CHILD_TAB_WINDOW_MS = 5000;
var TRUSTED_ACTION_KINDS = new Set(["click", "submit", "key"]);
var webNavRegistered = false;
var tabsRegistered = false;
var runtimeMsgRegistered = false;
function attachmentKey(tabId, documentId) {
  return `${tabId}:${documentId || "unknown"}`;
}
function nextSeq(session) {
  return session.seq++;
}
function getActiveSessionForTab(tabId) {
  const sid = activeSessionByTab.get(tabId);
  if (!sid)
    return;
  return sessions.get(sid);
}
function findFirstActiveSession() {
  for (const session of sessions.values()) {
    if (!session.paused && !session.macro)
      return session;
  }
  return;
}
function getCurrentAttachment(session) {
  if (!session.activeAttachmentKey)
    return;
  return session.attachments.get(session.activeAttachmentKey);
}
function createAttachment(tabId, documentId, frameId, url, lifecycle, reason, openerTabId) {
  return {
    key: attachmentKey(tabId, documentId),
    tabId,
    documentId,
    frameId,
    url,
    openerTabId,
    attachedAt: Date.now(),
    detachedAt: undefined,
    lifecycle,
    reason
  };
}
function emitMonEvent(session, kind, extra = {}, attachmentOverride) {
  const seq = nextSeq(session);
  session.counts.evt++;
  if (kind === "mut")
    session.counts.mut++;
  else if (kind === "fetch" || kind === "xhr" || kind === "sse" || kind.startsWith("ws_") || kind === "beacon" || kind === "beacon_error" || kind.startsWith("broadcast_"))
    session.counts.net++;
  else if (kind === "nav")
    session.counts.nav++;
  const attachment = attachmentOverride || getCurrentAttachment(session);
  const base = {};
  if (attachment) {
    base.tid = attachment.tabId;
    if (attachment.documentId)
      base.doc = attachment.documentId;
    if (attachment.lifecycle)
      base.lif = attachment.lifecycle;
    if (attachment.url && extra.u === undefined && extra.url === undefined)
      base.u = attachment.url;
  }
  sendToHost({
    type: "event",
    event: kind,
    sid: session.sessionId,
    ...session.macro ? { macro: true } : {},
    ...session.taskId ? { taskId: session.taskId } : {},
    s: seq,
    t: Date.now(),
    ...base,
    ...extra
  });
  return seq;
}
function recordTrustedAction(session, kind, seq, tabId, documentId) {
  if (!TRUSTED_ACTION_KINDS.has(kind))
    return;
  session.lastTrustedAction = {
    seq,
    tabId,
    documentId,
    kind,
    at: Date.now()
  };
}
function detachAttachment(session, attachment, reason) {
  attachment.detachedAt = Date.now();
  emitMonEvent(session, "mon_detach", { reason }, attachment);
}
function activateAttachment(session, attachment) {
  session.attachments.set(attachment.key, attachment);
  session.activeAttachmentKey = attachment.key;
  session.url = attachment.url || session.url;
  activeSessionByTab.set(attachment.tabId, session.sessionId);
}
function switchToAttachment(session, nextAttachment, reason) {
  const current = getCurrentAttachment(session);
  if (current && current.key === nextAttachment.key) {
    current.url = nextAttachment.url || current.url;
    current.lifecycle = nextAttachment.lifecycle || current.lifecycle;
    current.openerTabId = nextAttachment.openerTabId ?? current.openerTabId;
    current.reason = nextAttachment.reason;
    session.url = current.url || session.url;
    return;
  }
  if (current) {
    const detachReason = reason === "child_tab" ? "child_tab_handoff" : reason === "focus_switch" ? "focus_switch_handoff" : "document_replaced";
    detachAttachment(session, current, detachReason);
    if (current.tabId !== nextAttachment.tabId) {
      activeSessionByTab.delete(current.tabId);
      sendDisarmToTab(current.tabId, current.documentId);
      if (session.macro)
        badge(current.tabId, "");
    }
  }
  activateAttachment(session, nextAttachment);
  emitMonEvent(session, "mon_attach", {
    reason,
    ...nextAttachment.openerTabId !== undefined ? { openerTid: nextAttachment.openerTabId } : {},
    ...nextAttachment.url ? { u: nextAttachment.url } : {}
  }, nextAttachment);
}
async function sendTabMessage(tabId, payload, documentId) {
  if (documentId) {
    return chrome.tabs.sendMessage(tabId, payload, { documentId });
  }
  return chrome.tabs.sendMessage(tabId, payload);
}
async function ensureContentScript(tabId, documentId) {
  try {
    await sendTabMessage(tabId, { type: "monitor_ping" }, documentId);
    return { connected: true };
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    } catch (injectErr) {
      return { connected: false, error: `content script could not be re-injected on tab ${tabId} — try 'interceptor reload': ${injectErr.message}` };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      await sendTabMessage(tabId, { type: "monitor_ping" }, documentId);
      return { connected: true };
    } catch (retryErr) {
      return { connected: false, error: `content script re-injected but still not responding on tab ${tabId} — try 'interceptor reload': ${retryErr.message}` };
    }
  }
}
async function sendArmToTab(tabId, sessionId, startedAt, documentId, armOpts) {
  const check = await ensureContentScript(tabId, documentId);
  if (!check.connected)
    return { success: false, error: check.error };
  try {
    const armed = await sendTabMessage(tabId, {
      type: "monitor_arm",
      sessionId,
      startedAt,
      ...armOpts?.persistBodies ? { persistBodies: true } : {},
      ...armOpts?.bodyCapBytes ? { bodyCapBytes: armOpts.bodyCapBytes } : {},
      ...armOpts?.macro ? { macro: armOpts.macro } : {}
    }, documentId);
    if (armOpts?.macro && armed?.hidesPasswords !== true) {
      await sendDisarmToTab(tabId, documentId);
      return { success: false, error: "this tab still runs an older recorder, which writes password keys down; reload this tab and record again" };
    }
    if (armOpts?.macro)
      badge(tabId, "REC");
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
}
async function rearmTabForSession(tabId, session, documentId) {
  const sRec = session;
  return sendArmToTab(tabId, session.sessionId, session.startedAt, documentId, { persistBodies: sRec._persistBodies, bodyCapBytes: sRec._bodyCapBytes, macro: session.macro });
}
function badge(tabId, text) {
  const quiet = (p) => {
    if (p instanceof Promise)
      p.catch(() => {});
  };
  try {
    quiet(chrome.action?.setBadgeText({ tabId, text }));
    if (text)
      quiet(chrome.action?.setBadgeBackgroundColor({ tabId, color: "#d70015" }));
  } catch {}
}
async function sendDisarmToTab(tabId, documentId) {
  try {
    return await sendTabMessage(tabId, { type: "monitor_disarm" }, documentId);
  } catch (err) {
    console.error(`sendDisarmToTab failed for tab ${tabId}:`, err.message);
    return null;
  }
}
async function getTopFrameContext(tabId) {
  try {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    return {
      documentId: frame?.documentId,
      url: frame?.url,
      lifecycle: frame?.documentLifecycle
    };
  } catch {
    return {};
  }
}
function registerWebNavListenersOnce() {
  if (webNavRegistered)
    return;
  const webNavigation = chrome.webNavigation;
  if (!webNavigation)
    return;
  webNavRegistered = true;
  webNavigation.onCommitted?.addListener((details) => {
    if (details.frameId !== 0)
      return;
    const pendingChild = pendingChildTabs.get(details.tabId);
    if (pendingChild) {
      const session = sessions.get(pendingChild.sessionId);
      if (session && !session.paused) {
        adoptChildTab(details.tabId, pendingChild.openerTabId).catch(() => {});
        switchToAttachment(session, createAttachment(details.tabId, details.documentId, details.frameId, details.url, details.documentLifecycle, "child_tab", pendingChild.openerTabId), "child_tab");
        emitMonEvent(session, "nav", {
          u: details.url,
          typ: details.transitionType === "reload" ? "reload" : "hard",
          tt: details.transitionType,
          tq: details.transitionQualifiers
        });
      }
      pendingChildTabs.delete(details.tabId);
      return;
    }
    const session = getActiveSessionForTab(details.tabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    if (!current || current.documentId !== details.documentId) {
      switchToAttachment(session, createAttachment(details.tabId, details.documentId, details.frameId, details.url, details.documentLifecycle, details.transitionType === "reload" ? "reload" : "start"), details.transitionType === "reload" ? "reload" : "start");
    } else {
      current.url = details.url;
      current.lifecycle = details.documentLifecycle;
      session.url = details.url;
    }
    emitMonEvent(session, "nav", {
      u: details.url,
      typ: details.transitionType === "reload" ? "reload" : "hard",
      tt: details.transitionType,
      tq: details.transitionQualifiers
    });
  });
  webNavigation.onHistoryStateUpdated?.addListener((details) => {
    if (details.frameId !== 0)
      return;
    const session = getActiveSessionForTab(details.tabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    if (current) {
      current.url = details.url;
      current.lifecycle = details.documentLifecycle;
      if (details.documentId)
        current.documentId = details.documentId;
      session.url = details.url;
    }
    emitMonEvent(session, "nav", {
      u: details.url,
      typ: "history",
      tt: details.transitionType,
      tq: details.transitionQualifiers
    });
    rearmTabForSession(details.tabId, session, current?.documentId).then((res) => {
      if (!res.success)
        console.error(`re-arm after history nav failed on tab ${details.tabId}:`, res.error);
    });
  });
  webNavigation.onReferenceFragmentUpdated?.addListener((details) => {
    if (details.frameId !== 0)
      return;
    const session = getActiveSessionForTab(details.tabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    if (current) {
      current.url = details.url;
      current.lifecycle = details.documentLifecycle;
      if (details.documentId)
        current.documentId = details.documentId;
      session.url = details.url;
    }
    emitMonEvent(session, "nav", {
      u: details.url,
      typ: "reference",
      tt: details.transitionType,
      tq: details.transitionQualifiers
    });
    rearmTabForSession(details.tabId, session, current?.documentId).then((res) => {
      if (!res.success)
        console.error(`re-arm after fragment nav failed on tab ${details.tabId}:`, res.error);
    });
  });
  webNavigation.onCompleted?.addListener((details) => {
    if (details.frameId !== 0)
      return;
    const session = getActiveSessionForTab(details.tabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    rearmTabForSession(details.tabId, session, current?.documentId).then((res) => {
      if (!res.success)
        console.error(`re-arm after navigation completed failed on tab ${details.tabId}:`, res.error);
    });
  });
  webNavigation.onTabReplaced?.addListener((details) => {
    const session = getActiveSessionForTab(details.replacedTabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    if (!current)
      return;
    detachAttachment(session, current, "tab_replaced");
    activeSessionByTab.delete(details.replacedTabId);
    const replacement = createAttachment(details.tabId, current.documentId, 0, current.url, current.lifecycle, "tab_replaced", current.openerTabId);
    activateAttachment(session, replacement);
    emitMonEvent(session, "mon_attach", {
      reason: "tab_replaced",
      ...replacement.url ? { u: replacement.url } : {}
    }, replacement);
  });
}
async function handleFocusActivated(tabId) {
  const session = findFirstActiveSession();
  if (!session)
    return;
  const current = getCurrentAttachment(session);
  if (current && current.tabId === tabId)
    return;
  if (pendingChildTabs.has(tabId))
    return;
  let inGroup = false;
  try {
    inGroup = await isTabInAnyManagedGroup(tabId);
  } catch {
    return;
  }
  if (!inGroup)
    return;
  if (pendingChildTabs.has(tabId))
    return;
  if (current && current.tabId === tabId)
    return;
  if (current && current.attachedAt && current.tabId === tabId && Date.now() - current.attachedAt < FOCUS_SWITCH_GUARD_MS)
    return;
  let ctx = {};
  try {
    ctx = await getTopFrameContext(tabId);
  } catch {}
  let tabUrl = ctx.url;
  if (!tabUrl) {
    try {
      const tab = await chrome.tabs.get(tabId);
      tabUrl = tab.url;
    } catch {}
  }
  if (getActiveSessionForTab(tabId)?.macro)
    return;
  const next = createAttachment(tabId, ctx.documentId, 0, tabUrl, ctx.lifecycle, "focus_switch");
  switchToAttachment(session, next, "focus_switch");
  const armRes = await rearmTabForSession(tabId, session, ctx.documentId);
  if (!armRes.success) {
    console.error(`focus_switch arm failed for tab ${tabId}: ${armRes.error}`);
  }
}
function registerTabListenersOnce() {
  if (tabsRegistered)
    return;
  const tabs = chrome.tabs;
  if (!tabs)
    return;
  tabsRegistered = true;
  tabs.onActivated?.addListener((info) => {
    handleFocusActivated(info.tabId);
  });
  tabs.onCreated?.addListener((tab) => {
    if (!tab.id || tab.openerTabId === undefined)
      return;
    const session = getActiveSessionForTab(tab.openerTabId);
    if (!session || session.paused)
      return;
    const current = getCurrentAttachment(session);
    if (!current || current.tabId !== tab.openerTabId)
      return;
    const trusted = session.lastTrustedAction;
    if (!trusted)
      return;
    if (trusted.tabId !== current.tabId)
      return;
    if (Date.now() - trusted.at > CHILD_TAB_WINDOW_MS)
      return;
    pendingChildTabs.set(tab.id, {
      sessionId: session.sessionId,
      openerTabId: tab.openerTabId,
      createdAt: Date.now()
    });
  });
  tabs.onRemoved?.addListener((tabId) => {
    pendingChildTabs.delete(tabId);
    const session = getActiveSessionForTab(tabId);
    if (!session)
      return;
    const current = getCurrentAttachment(session);
    const dur = Date.now() - session.startedAt;
    try {
      if (current) {
        try {
          detachAttachment(session, current, "tab_closed");
        } catch (err) {
          console.error(`detachAttachment during tab_closed failed:`, err.message);
        }
      }
      try {
        sendToHost({
          type: "event",
          event: "mon_stop",
          sid: session.sessionId,
          ...session.taskId ? { taskId: session.taskId } : {},
          s: nextSeq(session),
          t: Date.now(),
          reason: "tab_closed",
          evt: session.counts.evt,
          mut: session.counts.mut,
          net: session.counts.net,
          nav: session.counts.nav,
          dur
        });
      } catch (err) {
        console.error(`sendToHost(mon_stop/tab_closed) failed:`, err.message);
      }
    } finally {
      sessions.delete(session.sessionId);
      activeSessionByTab.delete(tabId);
      clearPendingChildTabsForSession(session.sessionId);
    }
  });
}
function registerRuntimeMessageListenerOnce() {
  if (runtimeMsgRegistered)
    return;
  const runtime = chrome.runtime;
  if (!runtime?.onMessage)
    return;
  runtimeMsgRegistered = true;
  runtime.onMessage.addListener(monitorRuntimeMessageListener);
}
function registerMonitorListeners() {
  registerWebNavListenersOnce();
  registerTabListenersOnce();
  registerRuntimeMessageListenerOnce();
}
function monitorRuntimeMessageListener(msg, sender, sendResponse) {
  if (!msg || typeof msg !== "object")
    return;
  if (msg.type !== "mon_evt")
    return;
  try {
    const tabId = sender.tab?.id;
    const frameId = sender.frameId ?? 0;
    const senderMeta = sender;
    const documentId = senderMeta.documentId;
    const lifecycle = senderMeta.documentLifecycle;
    if (tabId === undefined) {
      sendResponse({ success: false, error: "no tab id on sender" });
      return true;
    }
    const session = getActiveSessionForTab(tabId);
    if (!session) {
      sendResponse({ success: false, error: "no active session for tab" });
      return true;
    }
    if (session.paused) {
      sendResponse({ success: true, dropped: "paused" });
      return true;
    }
    const current = getCurrentAttachment(session);
    if (documentId && current?.documentId && current.documentId !== documentId) {
      sendResponse({ success: false, error: "sender document is not the active attachment" });
      return true;
    }
    if (current && documentId)
      current.documentId = documentId;
    if (current && lifecycle)
      current.lifecycle = lifecycle;
    const obj = msg.obj || {};
    const kind = obj.k || "unknown";
    const stripped = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === "k")
        continue;
      stripped[k] = v;
    }
    if (frameId !== 0)
      stripped.fid = frameId;
    if (tabId !== undefined)
      stripped.tid = tabId;
    if (documentId)
      stripped.doc = documentId;
    if (lifecycle)
      stripped.lif = lifecycle;
    const emittedSeq = emitMonEvent(session, kind, stripped, current);
    if (obj.tr !== false) {
      recordTrustedAction(session, kind, emittedSeq, tabId, documentId);
    }
    sendResponse({ success: true });
  } catch (err) {
    try {
      sendResponse({ success: false, error: err.message });
    } catch {}
  }
  return true;
}
async function resolveTabForMonitor(group) {
  if (group) {
    const namedGroupId = await ensureNamedGroup(group);
    if (namedGroupId !== -1) {
      const tabs = await chrome.tabs.query({ groupId: namedGroupId });
      if (tabs.length > 0) {
        const active = tabs.find((tab) => tab.active) || tabs[0];
        if (active.id)
          return { tabId: active.id };
      }
    }
    return { error: `group '${group}' has no tabs — open one with 'interceptor open <url> --group ${group}'` };
  }
  const groupId = await ensureInterceptorGroup();
  if (groupId !== -1) {
    const tabs = await chrome.tabs.query({ groupId });
    if (tabs.length > 0) {
      const active = tabs.find((tab) => tab.active) || tabs[0];
      if (active.id)
        return { tabId: active.id };
    }
  }
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id) {
    const inGroup = await isTabInAnyManagedGroup(activeTab.id);
    if (inGroup)
      return { tabId: activeTab.id };
  }
  return { error: "no interceptor-managed tab found — use 'interceptor tab new' or pass --tab" };
}
var currentTab = (session) => getCurrentAttachment(session)?.tabId ?? session.rootTabId;
function namedSession(action, tabId) {
  if (action.sessionId !== undefined) {
    return sessions.get(String(action.sessionId)) ?? { error: `recording ${action.sessionId} is not going on` };
  }
  if (tabId !== undefined) {
    return getActiveSessionForTab(tabId) ?? { error: `no active monitor session on tab ${tabId}` };
  }
  const all = [...sessions.values()];
  if (all.length === 0)
    return { error: "no active monitor session" };
  const group = typeof action.group === "string" && action.group.length > 0 ? action.group : undefined;
  const own = group ? all.filter((session) => session.group === group) : all;
  if (own.length === 1)
    return own[0];
  const list = (own.length > 0 ? own : all).map((session) => `${session.sessionId} on tab ${currentTab(session)}${session.group ? ` (group '${session.group}')` : ""}`);
  return {
    error: `${own.length > 0 ? `${own.length} recordings are` : "no recording is"} going on${group ? ` in group '${group}'` : ""}; ` + `name the one you mean with 'interceptor monitor ${action.type.slice("monitor_".length)} <id>': ${list.join(", ")}`
  };
}
function clearPendingChildTabsForSession(sessionId) {
  for (const [tabId, pending] of pendingChildTabs) {
    if (pending.sessionId === sessionId)
      pendingChildTabs.delete(tabId);
  }
}
async function handleMonitorActions(action, tabId) {
  switch (action.type) {
    case "monitor_start": {
      let resolvedTabId = tabId;
      if (!resolvedTabId) {
        const resolved = await resolveTabForMonitor(typeof action.group === "string" && action.group.length > 0 ? action.group : undefined);
        if (resolved.error || !resolved.tabId) {
          return { success: false, error: resolved.error || "no interceptor-managed tab found" };
        }
        resolvedTabId = resolved.tabId;
      }
      if (activeSessionByTab.has(resolvedTabId)) {
        const existingSid = activeSessionByTab.get(resolvedTabId);
        return {
          success: false,
          error: `monitor already active on tab ${resolvedTabId} (session ${existingSid.slice(0, 8)})`,
          data: { sessionId: existingSid }
        };
      }
      const sessionId = crypto.randomUUID();
      const startedAt = Date.now();
      const instruction = action.instruction || undefined;
      const taskId = typeof action.taskId === "string" ? action.taskId : undefined;
      let url;
      try {
        const tab = await chrome.tabs.get(resolvedTabId);
        url = tab.url;
      } catch {}
      const frame = await getTopFrameContext(resolvedTabId);
      const initialAttachment = createAttachment(resolvedTabId, frame.documentId, 0, frame.url || url, frame.lifecycle, "start");
      const session = {
        sessionId,
        taskId,
        ...typeof action.group === "string" && action.group.length > 0 ? { group: action.group } : {},
        rootTabId: resolvedTabId,
        startedAt,
        instruction,
        paused: false,
        ...action.macro && typeof action.macro === "object" ? { macro: { network: action.macro.network === true } } : {},
        seq: 0,
        counts: { evt: 0, mut: 0, net: 0, nav: 0 },
        url: initialAttachment.url || url,
        attachments: new Map([[initialAttachment.key, initialAttachment]]),
        activeAttachmentKey: initialAttachment.key
      };
      const persistBodies = action.persistBodies === true;
      const bodyCapBytes = typeof action.bodyCapBytes === "number" ? action.bodyCapBytes : undefined;
      const armResult = await sendArmToTab(resolvedTabId, sessionId, startedAt, initialAttachment.documentId, { persistBodies, bodyCapBytes, macro: session.macro });
      if (!armResult.success) {
        return { success: false, error: armResult.error, tabId: resolvedTabId };
      }
      session._persistBodies = persistBodies;
      session._bodyCapBytes = bodyCapBytes;
      sessions.set(sessionId, session);
      activeSessionByTab.set(resolvedTabId, sessionId);
      sendToHost({
        type: "event",
        event: "mon_start",
        sid: sessionId,
        ...session.macro ? { macro: true } : {},
        ...taskId ? { taskId } : {},
        s: nextSeq(session),
        t: startedAt,
        tid: resolvedTabId,
        url: session.url,
        ins: instruction
      });
      emitMonEvent(session, "mon_attach", {
        reason: "start",
        ...session.url ? { u: session.url } : {}
      }, initialAttachment);
      const capture = typeof action.capture === "string" ? action.capture : undefined;
      const shouldReload = action.reload === true;
      if (capture === "page-comm" && shouldReload) {
        try {
          await chrome.tabs.reload(resolvedTabId);
        } catch (err) {
          return { success: false, error: `monitor started but reload failed: ${err.message}`, tabId: resolvedTabId };
        }
      }
      return {
        success: true,
        data: {
          sessionId,
          tabId: resolvedTabId,
          startedAt,
          url: session.url,
          instruction,
          ...session.macro ? { hidesPasswords: true } : {},
          ...taskId ? { taskId } : {},
          ...capture ? { capture } : {},
          ...shouldReload ? { reload: true, mode: "from-start" } : {},
          ...capture === "page-comm" && !shouldReload ? { note: "page-comm attach-now captures future WebSocket, Beacon, and BroadcastChannel activity; existing WebSocket instances are not retroactively captured" } : {}
        }
      };
    }
    case "monitor_stop": {
      const session = namedSession(action, tabId);
      if ("error" in session)
        return { success: false, error: session.error };
      const sid = session.sessionId;
      const current = getCurrentAttachment(session);
      const resolvedTabId = currentTab(session);
      const disarmRes = activeSessionByTab.get(resolvedTabId) !== sid ? null : await sendDisarmToTab(resolvedTabId, current?.documentId);
      const dur = Date.now() - session.startedAt;
      const countsSnapshot = { ...session.counts };
      try {
        if (current) {
          try {
            detachAttachment(session, current, "user_stop");
          } catch (err) {
            console.error(`detachAttachment during monitor_stop failed:`, err.message);
          }
        }
        try {
          sendToHost({
            type: "event",
            event: "mon_stop",
            sid: session.sessionId,
            ...session.taskId ? { taskId: session.taskId } : {},
            s: nextSeq(session),
            t: Date.now(),
            reason: "user",
            evt: session.counts.evt,
            mut: session.counts.mut,
            net: session.counts.net,
            nav: session.counts.nav,
            dur
          });
        } catch (err) {
          console.error(`sendToHost(mon_stop) failed:`, err.message);
        }
      } finally {
        if (session.macro)
          for (const a of session.attachments.values())
            badge(a.tabId, "");
        sessions.delete(sid);
        for (const [tab, on] of activeSessionByTab)
          if (on === sid)
            activeSessionByTab.delete(tab);
        clearPendingChildTabsForSession(sid);
      }
      return {
        success: true,
        data: {
          sessionId: sid,
          tabId: resolvedTabId,
          dur,
          evt: countsSnapshot.evt,
          mut: countsSnapshot.mut,
          net: countsSnapshot.net,
          nav: countsSnapshot.nav,
          contentDisarm: disarmRes
        }
      };
    }
    case "monitor_status": {
      if (action.tabId && typeof action.tabId === "number") {
        const sid = activeSessionByTab.get(action.tabId);
        if (!sid)
          return { success: true, data: { active: false, tabId: action.tabId } };
        const session = sessions.get(sid);
        const current = getCurrentAttachment(session);
        return {
          success: true,
          data: {
            active: !session.paused,
            paused: session.paused,
            sessionId: session.sessionId,
            tabId: current?.tabId ?? action.tabId,
            documentId: current?.documentId,
            startedAt: session.startedAt,
            url: session.url,
            instruction: session.instruction,
            counts: session.counts,
            ageMs: Date.now() - session.startedAt
          }
        };
      }
      const list = Array.from(sessions.values()).map((session) => {
        const current = getCurrentAttachment(session);
        return {
          sessionId: session.sessionId,
          tabId: current?.tabId ?? session.rootTabId,
          documentId: current?.documentId,
          startedAt: session.startedAt,
          url: session.url,
          instruction: session.instruction,
          paused: session.paused,
          counts: session.counts,
          ageMs: Date.now() - session.startedAt
        };
      });
      return { success: true, data: { active: list.length > 0, sessions: list } };
    }
    case "monitor_pause": {
      const session = namedSession(action, tabId);
      if ("error" in session)
        return { success: false, error: session.error };
      const sid = session.sessionId;
      session.paused = true;
      if (session.macro)
        badge(currentTab(session), "II");
      sendToHost({
        type: "event",
        event: "mon_pause",
        sid,
        ...session.macro ? { macro: true } : {},
        ...session.taskId ? { taskId: session.taskId } : {},
        s: nextSeq(session),
        t: Date.now(),
        ...getCurrentAttachment(session) ? { tid: getCurrentAttachment(session).tabId } : {}
      });
      return { success: true, data: { sessionId: sid, paused: true } };
    }
    case "monitor_resume": {
      const session = namedSession(action, tabId);
      if ("error" in session)
        return { success: false, error: session.error };
      const sid = session.sessionId;
      const current = getCurrentAttachment(session);
      const resolvedTabId = currentTab(session);
      session.paused = false;
      sendToHost({
        type: "event",
        event: "mon_resume",
        sid,
        ...session.macro ? { macro: true } : {},
        ...session.taskId ? { taskId: session.taskId } : {},
        s: nextSeq(session),
        t: Date.now(),
        ...current ? { tid: current.tabId, doc: current.documentId } : {}
      });
      if (activeSessionByTab.get(resolvedTabId) === sid) {
        const armResult = await rearmTabForSession(resolvedTabId, session, current?.documentId);
        if (!armResult.success) {
          console.error(`re-arm after resume failed on tab ${resolvedTabId}:`, armResult.error);
        }
      }
      return { success: true, data: { sessionId: sid, paused: false } };
    }
  }
  return { success: false, error: `unknown monitor action: ${action.type}` };
}

// extension/src/background/keepawake.ts
var KEEPAWAKE_STORAGE_KEY = "interceptor_keepawake";
var IDLE_DETECTION_SECONDS = 60;
async function setKeepAwake(on, level = "system") {
  if (on) {
    chrome.power.requestKeepAwake(level);
    await chrome.storage.local.set({ [KEEPAWAKE_STORAGE_KEY]: { on: true, level } });
    return { on: true, level };
  }
  chrome.power.releaseKeepAwake();
  await chrome.storage.local.set({ [KEEPAWAKE_STORAGE_KEY]: { on: false } });
  return { on: false };
}
function queryIdleState(detectionInterval = IDLE_DETECTION_SECONDS) {
  return new Promise((resolve) => {
    chrome.idle.queryState(detectionInterval, (state) => resolve(state));
  });
}
async function handlePowerIdleActions(action) {
  if (action.type === "keepawake") {
    const level = action.level === "display" ? "display" : "system";
    const result = await setKeepAwake(action.on === true, level);
    return { success: true, data: result };
  }
  if (action.type === "idle_state") {
    const interval = typeof action.detectionInterval === "number" && action.detectionInterval > 0 ? action.detectionInterval : undefined;
    const state = await queryIdleState(interval);
    return { success: true, data: { state } };
  }
  return { success: false, error: `unknown power/idle action: ${action.type}` };
}

// extension/src/background/frame-net.ts
var FRAME_NET_TYPES = ["sub_frame", "script", "csp_report", "websocket", "other"];
var REQUEST_BODY_CAP = 64 * 1024;
var PENDING_CAP = 5000;
function originOf(url) {
  if (!url)
    return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
function isUnhookedFrameRequest(d, topOrigin) {
  if (d.frameId <= 0 || !topOrigin)
    return false;
  if (d.type === "sub_frame") {
    const own = originOf(d.url);
    return own !== null && own !== topOrigin;
  }
  return d.initiator !== topOrigin;
}
function headerRecord(headers) {
  const out = {};
  for (const h of headers ?? []) {
    const name = h.name.toLowerCase();
    const value = h.value ?? (h.binaryValue ? String.fromCharCode(...new Uint8Array(h.binaryValue)) : "");
    out[name] = name in out ? `${out[name]}
${value}` : value;
  }
  return out;
}
function base64(bytes) {
  let s = "";
  for (let i = 0;i < bytes.length; i++)
    s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function requestBodyText(body) {
  if (!body || body.error)
    return null;
  if (body.formData) {
    const text = JSON.stringify(body.formData);
    return { requestBody: text.slice(0, REQUEST_BODY_CAP), requestBodyBytes: text.length, truncated: text.length > REQUEST_BODY_CAP };
  }
  const parts = [];
  for (const p of body.raw ?? [])
    if (p.bytes)
      parts.push(new Uint8Array(p.bytes));
  if (parts.length === 0)
    return null;
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const bytes = new Uint8Array(Math.min(total, REQUEST_BODY_CAP));
  let at = 0;
  for (const p of parts) {
    if (at >= bytes.length)
      break;
    const take = p.subarray(0, bytes.length - at);
    bytes.set(take, at);
    at += take.length;
  }
  const truncated = total > REQUEST_BODY_CAP;
  try {
    return { requestBody: new TextDecoder("utf-8", { fatal: true }).decode(bytes), requestBodyBytes: total, truncated };
  } catch {
    return { requestBody: base64(bytes), requestBodyBytes: total, requestBodyEncoding: "base64", truncated };
  }
}
var deliverToFrame = async (tabId, frameId, entry) => {
  const send = (fid) => chrome.tabs.sendMessage(tabId, { type: "net_buffer_push", entry }, { frameId: fid });
  try {
    await send(frameId);
  } catch {
    if (frameId !== 0) {
      try {
        await send(0);
      } catch {}
    }
  }
};
function createFrameNetCapture(deliver = deliverToFrame, lookupTop) {
  const topOrigins = new Map;
  const pending = new Map;
  const earlyHeaders = new Map;
  const topOrigin = async (tabId) => {
    const known = topOrigins.get(tabId);
    if (known)
      return known;
    const looked = lookupTop ? await lookupTop(tabId) : null;
    if (looked)
      topOrigins.set(tabId, looked);
    return looked;
  };
  const finish = (requestId, fields, responseHeaders) => {
    const p = pending.get(requestId);
    if (!p)
      return;
    pending.delete(requestId);
    const { tabId, frameId, parentFrameId, ...rest } = p;
    const headers = headerRecord(responseHeaders);
    const entry = { ...rest, ...fields, timestamp: Math.round(fields.timestamp), contentType: (headers["content-type"] ?? "").toLowerCase(), responseHeaders: headers };
    deliver(tabId, rest.resourceType === "sub_frame" ? Math.max(parentFrameId, 0) : frameId, entry);
  };
  return {
    setTopOrigin(tabId, url) {
      const o = originOf(url);
      if (o)
        topOrigins.set(tabId, o);
    },
    forgetTab(tabId) {
      topOrigins.delete(tabId);
    },
    async onBeforeRequest(d) {
      if (d.tabId < 0 || d.frameId <= 0)
        return;
      const known = topOrigins.get(d.tabId);
      const unhooked = isUnhookedFrameRequest(d, known ?? await topOrigin(d.tabId));
      const early = earlyHeaders.get(d.requestId);
      earlyHeaders.delete(d.requestId);
      if (!unhooked)
        return;
      if (pending.size >= PENDING_CAP)
        pending.delete(pending.keys().next().value);
      const body = requestBodyText(d.requestBody);
      pending.set(d.requestId, {
        url: d.url,
        method: d.method,
        body: "",
        type: "webrequest",
        source: "webrequest",
        resourceType: d.type,
        truncated: false,
        requestHeaders: early ?? {},
        initiator: d.initiator,
        ...body ?? {},
        tabId: d.tabId,
        frameId: d.frameId,
        parentFrameId: d.parentFrameId
      });
    },
    onSendHeaders(d) {
      if (d.tabId < 0 || d.frameId <= 0)
        return;
      const p = pending.get(d.requestId);
      if (p) {
        p.requestHeaders = headerRecord(d.requestHeaders);
        return;
      }
      if (topOrigins.has(d.tabId))
        return;
      if (earlyHeaders.size >= PENDING_CAP)
        earlyHeaders.delete(earlyHeaders.keys().next().value);
      earlyHeaders.set(d.requestId, headerRecord(d.requestHeaders));
    },
    onBeforeRedirect(d) {
      finish(d.requestId, { status: d.statusCode, timestamp: d.timeStamp, redirectUrl: d.redirectUrl, fromCache: d.fromCache }, d.responseHeaders);
    },
    onCompleted(d) {
      finish(d.requestId, { status: d.statusCode, timestamp: d.timeStamp, fromCache: d.fromCache }, d.responseHeaders);
    },
    onErrorOccurred(d) {
      finish(d.requestId, { status: 0, timestamp: d.timeStamp, error: d.error }, undefined);
    },
    pendingCount() {
      return pending.size;
    }
  };
}
function registerFrameNetCapture() {
  const wr = chrome.webRequest;
  if (!wr?.onBeforeRequest)
    return;
  const capture = createFrameNetCapture(deliverToFrame, async (tabId) => {
    try {
      return originOf((await chrome.tabs.get(tabId)).url);
    } catch {
      return null;
    }
  });
  const filter = { urls: ["<all_urls>"], types: [...FRAME_NET_TYPES] };
  wr.onBeforeRequest.addListener((d) => {
    capture.onBeforeRequest(d);
    return;
  }, filter, ["requestBody"]);
  wr.onSendHeaders.addListener((d) => capture.onSendHeaders(d), filter, ["requestHeaders"]);
  wr.onBeforeRedirect.addListener((d) => capture.onBeforeRedirect(d), filter, ["responseHeaders"]);
  wr.onCompleted.addListener((d) => capture.onCompleted(d), filter, ["responseHeaders"]);
  wr.onErrorOccurred.addListener((d) => capture.onErrorOccurred(d), filter);
  chrome.webNavigation?.onCommitted.addListener((d) => {
    if (d.frameId === 0)
      capture.setTopOrigin(d.tabId, d.url);
  });
  chrome.tabs.onRemoved.addListener((tabId) => capture.forgetTab(tabId));
}

// extension/src/background/nav-status.ts
var ABORTED = "net::ERR_ABORTED";
function createNavStatus() {
  const tabs = new Map;
  const stale = (d) => {
    const current = tabs.get(d.tabId)?.requestId;
    return current !== undefined && d.requestId !== current;
  };
  const of = (tabId) => {
    let state = tabs.get(tabId);
    if (!state) {
      state = { inFlight: false };
      tabs.set(tabId, state);
    }
    return state;
  };
  return {
    requestStarted(d) {
      if (d.tabId < 0)
        return;
      tabs.set(d.tabId, { inFlight: true, url: d.url, ...d.requestId ? { requestId: d.requestId } : {} });
    },
    requestRedirected(d) {
      if (d.tabId < 0 || stale(d))
        return;
      const state = of(d.tabId);
      state.inFlight = true;
      if (d.redirectUrl)
        state.url = d.redirectUrl;
    },
    responseStarted(d) {
      if (d.tabId < 0 || stale(d))
        return;
      const state = of(d.tabId);
      state.inFlight = false;
      state.url = d.url;
      if (typeof d.statusCode === "number")
        state.status = d.statusCode;
    },
    requestFailed(d) {
      if (d.tabId < 0 || stale(d))
        return;
      const state = of(d.tabId);
      state.inFlight = false;
      if (d.error && d.error !== ABORTED) {
        state.netError = d.error;
        state.url = d.url;
      }
    },
    navigationFailed(d) {
      if (d.tabId < 0 || d.frameId !== 0 || !d.error || d.error === ABORTED)
        return;
      const state = of(d.tabId);
      if (state.requestId && state.inFlight || state.url && d.url && state.url !== d.url)
        return;
      state.inFlight = false;
      state.errorPage = true;
      state.netError ??= d.error;
      if (d.url)
        state.url ??= d.url;
    },
    forget(tabId) {
      tabs.delete(tabId);
    },
    get(tabId) {
      return tabs.get(tabId);
    }
  };
}
var navStatus = createNavStatus();
var NO_DOCUMENT = /^[0-]*$/;
var realDocument = (id) => typeof id === "string" && !NO_DOCUMENT.test(id);
var START_STALE_MS = 600000;
var CLOSED_REMEMBERED = 400;
function createNavHeard() {
  const starts = new Map;
  const showing = new Map;
  const closed = new Set;
  let serial = 0;
  const mainFrame = (d) => d.tabId >= 0 && !closed.has(d.tabId) && d.frameId === 0 && (d.documentLifecycle === undefined || d.documentLifecycle === "active");
  const arrive = (tabId, documentId, parsed) => {
    const was = showing.get(tabId);
    const id = realDocument(documentId) ? documentId : `local-${++serial}`;
    showing.set(tabId, { id, arrivals: (was?.arrivals ?? 0) + 1, parsed: parsed || was?.id === id && was.parsed });
    starts.delete(tabId);
  };
  return {
    navigationStarted(d) {
      if (!mainFrame(d))
        return;
      const now = Date.now(), s = starts.get(d.tabId);
      starts.set(d.tabId, { open: (s !== undefined && now - s.at <= START_STALE_MS ? s.open : 0) + 1, at: now });
    },
    navigationCommitted(d) {
      if (mainFrame(d))
        arrive(d.tabId, d.documentId, false);
    },
    documentParsed(d) {
      if (!mainFrame(d))
        return;
      const doc = showing.get(d.tabId);
      if (doc && (!realDocument(d.documentId) || d.documentId === doc.id))
        doc.parsed = true;
    },
    tabComplete(tabId) {
      const doc = showing.get(tabId);
      if (doc)
        doc.parsed = true;
    },
    navigationFailed(d) {
      if (!mainFrame(d))
        return;
      const doc = showing.get(d.tabId);
      if (doc && realDocument(d.documentId) && d.documentId === doc.id) {
        if (d.error && d.error !== ABORTED)
          doc.parsed = true;
        return;
      }
      if (!d.error || d.error === ABORTED) {
        const s = starts.get(d.tabId);
        if (s && s.open > 1)
          s.open--;
        else
          starts.delete(d.tabId);
        return;
      }
      arrive(d.tabId, d.documentId, true);
    },
    forget(tabId) {
      starts.delete(tabId);
      showing.delete(tabId);
      closed.add(tabId);
      if (closed.size > CLOSED_REMEMBERED)
        closed.delete(closed.values().next().value);
    },
    pending(tabId) {
      const s = starts.get(tabId);
      return s !== undefined && Date.now() - s.at <= START_STALE_MS;
    },
    arrivals(tabId) {
      return showing.get(tabId)?.arrivals ?? 0;
    },
    parsed(tabId) {
      return showing.get(tabId)?.parsed === true;
    },
    sizes() {
      return { starts: starts.size, showing: showing.size, closed: closed.size };
    }
  };
}
var navHeard;
function registerNavStatus() {
  const wr = chrome.webRequest;
  navHeard = undefined;
  if (!wr?.onBeforeRequest)
    return;
  const wn = chrome.webNavigation;
  if (wn?.onBeforeNavigate?.addListener && wn.onCommitted?.addListener && wn.onErrorOccurred?.addListener && wn.onDOMContentLoaded?.addListener) {
    const heard = navHeard = createNavHeard();
    wn.onBeforeNavigate.addListener((d) => heard.navigationStarted(d));
    wn.onCommitted.addListener((d) => heard.navigationCommitted(d));
    wn.onErrorOccurred.addListener((d) => heard.navigationFailed(d));
    wn.onDOMContentLoaded.addListener((d) => heard.documentParsed(d));
    wn.onCompleted?.addListener((d) => heard.documentParsed(d));
    chrome.tabs.onUpdated?.addListener((tabId, info) => {
      if (info.status === "complete" && !heard.pending(tabId))
        heard.tabComplete(tabId);
    });
    chrome.tabs.onRemoved.addListener((tabId) => heard.forget(tabId));
  }
  const filter = { urls: ["<all_urls>"], types: ["main_frame"] };
  wr.onBeforeRequest.addListener((d) => {
    navStatus.requestStarted(d);
    return;
  }, filter);
  wr.onBeforeRedirect.addListener((d) => navStatus.requestRedirected(d), filter);
  wr.onResponseStarted.addListener((d) => navStatus.responseStarted(d), filter);
  wr.onErrorOccurred.addListener((d) => navStatus.requestFailed(d), filter);
  chrome.webNavigation?.onErrorOccurred.addListener((d) => navStatus.navigationFailed(d));
  chrome.tabs.onRemoved.addListener((tabId) => navStatus.forget(tabId));
}
async function handleNavStatus(action, tabId, deps = { state: navStatus.get, waitForTabLoad, heard: navHeard }) {
  const wait = typeof action.wait === "number" && action.wait > 0 ? action.wait : 0;
  let navigated = false, timedOut = false;
  const heard = deps.heard;
  const arrivals = heard?.arrivals(tabId) ?? 0;
  const arrivedUnparsed = arrivals > 0 && !heard?.parsed(tabId) && !heard?.pending(tabId);
  const arrivedBefore = arrivals - Number(arrivedUnparsed);
  const loading = async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.pendingUrl)
      return true;
    if (!heard)
      return tab?.status === "loading";
    if (heard.pending(tabId))
      return true;
    if (tab?.status === "complete")
      heard.tabComplete(tabId);
    if (heard.parsed(tabId))
      return false;
    return tab?.status === "loading";
  };
  const request = deps.state(tabId);
  if (wait && (request?.inFlight || heard?.pending(tabId) || (!request || arrivedUnparsed) && await loading())) {
    const load = await deps.waitForTabLoad(tabId, wait, undefined, async () => {
      if (deps.state(tabId)?.inFlight)
        return false;
      if (heard?.pending(tabId))
        return false;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const parsed = heard?.parsed(tabId) === true && (!deps.state(tabId) || heard.arrivals(tabId) > arrivedBefore);
      return !tab || (tab.status === "complete" || parsed) && !tab.pendingUrl;
    });
    timedOut = load.settledOn === "timeout";
    navigated = !timedOut && !deps.state(tabId)?.inFlight;
  }
  const beforeFrame = deps.state(tabId);
  let frameError;
  try {
    const frame = await chrome.webNavigation?.getFrame({ tabId, frameId: 0 });
    if (frame && typeof frame.errorOccurred === "boolean")
      frameError = frame.errorOccurred;
  } catch {}
  const tabLoading = wait > 0 && !deps.state(tabId) && await loading();
  const state = deps.state(tabId);
  const inFlight = tabLoading || state?.inFlight === true;
  if (state !== beforeFrame || inFlight) {
    frameError = undefined;
    navigated = false;
  }
  if (navigated && heard && heard.arrivals(tabId) <= arrivedBefore)
    navigated = false;
  const errorPage = !inFlight && (frameError ?? state?.errorPage);
  return {
    success: true,
    data: {
      inFlight,
      navigated,
      ...timedOut ? { timedOut } : {},
      ...state?.url ? { url: state.url } : {},
      ...typeof state?.status === "number" ? { status: state.status } : {},
      ...state?.netError ? { netError: state.netError } : {},
      ...errorPage ? { errorPage: true } : {}
    }
  };
}

// extension/src/background/dialog-policy.ts
var ARM_TTL_MS = 30000;
var MAX_RECORDS = 20;
var MAX_COUNTED = 100;
var OPEN_DIALOG_WAIT_MS = 2000;
function makeDialogCodes() {
  const code = () => crypto.randomUUID().slice(0, 18);
  return Array.from({ length: MAX_COUNTED + 1 }, () => ({ confirm: code(), confirmLeft: code(), prompt: code(), promptLeft: code(), alert: code(), alertLeft: code(), end: code() }));
}
function armDialogsInPage(policy, text, eventName, offEventName, ttlMs, expiresAt = Infinity, match = null, codes = []) {
  const left = Math.min(ttlMs, expiresAt - Date.now());
  if (left <= 0)
    return false;
  document.dispatchEvent(new CustomEvent(offEventName, { detail: "rearm" }));
  const original = { confirm: window.confirm, prompt: window.prompt, alert: window.alert };
  let restored = false;
  const expires = Date.now() + left;
  const last = codes.length - 1;
  let count = 0;
  const say = (what) => {
    try {
      document.dispatchEvent(new CustomEvent(eventName, { detail: JSON.stringify(what) }));
    } catch {}
  };
  const report = (kind, message, answer, leftAlone) => {
    const i = count++;
    if (i >= last)
      return;
    let words = "";
    try {
      words = String(message ?? "").slice(0, 500);
    } catch {}
    say({ i, code: codes[i][leftAlone ? `${kind}Left` : kind], kind, message: words, answer, leftAlone });
  };
  const anotherOne = (kind, message) => {
    if (match === null)
      return false;
    let asked = "";
    try {
      asked = String(message ?? "");
    } catch {}
    if (asked.toLowerCase().includes(match.toLowerCase()))
      return false;
    report(kind, message, null, true);
    return true;
  };
  const confirm = function(message) {
    if (restored || Date.now() >= expires || anotherOne("confirm", message))
      return Reflect.apply(original.confirm, window, arguments);
    const answer = policy === "accept";
    report("confirm", message, answer);
    return answer;
  };
  const prompt = function(message, fallback) {
    if (restored || Date.now() >= expires || anotherOne("prompt", message))
      return Reflect.apply(original.prompt, window, arguments);
    const answer = policy === "accept" ? text ?? (fallback === undefined || fallback === null ? "" : String(fallback)) : null;
    report("prompt", message, answer);
    return answer;
  };
  const alert = function(message) {
    if (restored || Date.now() >= expires || anotherOne("alert", message))
      return Reflect.apply(original.alert, window, arguments);
    report("alert", message, null);
  };
  const answers = { confirm, prompt, alert };
  const names = ["confirm", "prompt", "alert"];
  const restore = () => {
    if (restored)
      return;
    restored = true;
    for (const name of names) {
      try {
        if (window[name] === answers[name])
          Reflect.set(window, name, original[name]);
      } catch {}
    }
    document.removeEventListener(offEventName, restore);
    window.removeEventListener("pagehide", restore);
    if (last >= 0)
      say({ total: count, code: codes[count < last ? count : last].end });
  };
  document.addEventListener(offEventName, restore);
  window.addEventListener("pagehide", restore);
  setTimeout(() => {
    if (!restored)
      document.dispatchEvent(new Event(offEventName));
  }, left);
  try {
    for (const name of names) {
      if (!Reflect.set(window, name, answers[name]) || window[name] !== answers[name])
        throw new Error("cannot override " + name);
    }
  } catch (err) {
    restore();
    throw err;
  }
  return true;
}
function relayDialogsInPage(eventName, offEventName, expiresAt = Infinity) {
  if (Date.now() >= expiresAt)
    return false;
  const onDialog = (event) => {
    try {
      chrome.runtime.sendMessage({ type: "interceptor_dialog", record: event.detail });
    } catch {}
  };
  const off = (event) => {
    if (event.detail === "rearm")
      return;
    document.removeEventListener(eventName, onDialog);
    document.removeEventListener(offEventName, off);
  };
  document.addEventListener(eventName, onDialog);
  document.addEventListener(offEventName, off);
  return true;
}
function disarmDialogsInPage(offEventName, expiresAt = Infinity, eventName = "") {
  let end;
  const hear = (event) => {
    end = event.detail;
  };
  if (Date.now() < expiresAt) {
    document.addEventListener(eventName, hear);
    document.dispatchEvent(new Event(offEventName));
    document.removeEventListener(eventName, hear);
  }
  return { now: Date.now(), end };
}
function createDialogLog(codes, policy, text = null) {
  const places = new Map;
  let total;
  const counted = () => Math.min(total ?? 0, MAX_COUNTED);
  return {
    add(raw) {
      let it = null;
      try {
        it = typeof raw === "string" ? JSON.parse(raw) : null;
      } catch {}
      if (!it)
        return;
      if (Number.isInteger(it.total)) {
        if (codes[Math.min(it.total, MAX_COUNTED)]?.end === it.code)
          total = it.total;
        return;
      }
      if (it.kind !== "confirm" && it.kind !== "prompt" && it.kind !== "alert")
        return;
      const i = it.i, leftAlone = it.leftAlone === true;
      if (!Number.isInteger(i) || places.has(i) || !codes[i] || codes[i][leftAlone ? `${it.kind}Left` : it.kind] !== it.code)
        return;
      const answer = leftAlone || it.kind === "alert" ? null : it.kind === "confirm" ? policy === "accept" : policy === "dismiss" ? null : text ?? String(it.answer ?? "");
      places.set(i, { kind: it.kind, message: String(it.message ?? "").slice(0, 500), answer, ...leftAlone ? { leftAlone } : {} });
    },
    list: () => [...places].sort((a, b) => a[0] - b[0]).filter(([i]) => i < MAX_RECORDS).map(([, record]) => record),
    leftAlone: () => [...places.values()].some((d) => d.leftAlone),
    more: () => Math.max(counted() - MAX_RECORDS, [...places.keys()].filter((i) => i >= MAX_RECORDS).length, 0),
    questions: () => [...places.values()].filter((d) => d.kind !== "alert" && !d.leftAlone).length,
    uncounted: () => (total ?? 0) > MAX_COUNTED,
    waiting: () => places.size < counted(),
    complete: () => total !== undefined && places.size === counted()
  };
}
var armed = new Map;
function holdsDialogAction(tabId, id) {
  return typeof id === "string" && armed.get(tabId)?.id === id;
}
function registerDialogRelay() {
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== "interceptor_dialog" || typeof sender.tab?.id !== "number")
      return;
    const arming = armed.get(sender.tab.id);
    if (arming?.frameId === sender.frameId)
      arming?.log.add(message.record);
    return;
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    const arming = armed.get(tabId);
    if (!arming)
      return;
    arming.closed = true;
    setTimeout(() => {
      if (armed.get(tabId) === arming)
        armed.delete(tabId);
    }, Math.max(0, arming.expires - Date.now()));
  });
}
async function handleDialogActions(action, tabId) {
  const scripting = chrome.scripting;
  if (typeof scripting?.executeScript !== "function")
    return { success: false, error: "this browser cannot answer page dialogs" };
  const frameId = action.frameId === undefined ? 0 : Number(action.frameId);
  if (!Number.isSafeInteger(frameId) || frameId < 0)
    return { success: false, error: "invalid dialog frame" };
  const active = armed.get(tabId);
  const disarm = async ({ target, expires, skew, log }) => {
    const [result] = await scripting.executeScript({ target, world: "MAIN", func: disarmDialogsInPage, args: [CH.dialogOff, expires + skew, CH.dialog] });
    if (!result?.result)
      throw new Error("could not confirm dialog cleanup");
    log.add(result.result.end);
    return result.result.now;
  };
  if (action.type === "dialog_arm") {
    const policy = action.policy === "accept" || action.policy === "dismiss" ? action.policy : null;
    if (!policy)
      return { success: false, error: "dialog_arm needs policy accept or dismiss" };
    const text = typeof action.text === "string" ? action.text : null;
    const match = typeof action.match === "string" && action.match.trim() ? action.match : null;
    if (action.match !== undefined && match === null)
      return { success: false, error: "dialog_arm needs words to match" };
    if (active && active.expires > Date.now())
      return { success: false, error: "another dialog action is active on this tab" };
    const target = { tabId };
    const codes = makeDialogCodes();
    const mine = { id: crypto.randomUUID(), frameId, target, expires: Date.now() + ARM_TTL_MS, skew: 0, log: createDialogLog(codes, policy, text) };
    armed.set(tabId, mine);
    const stillMine = () => {
      if (armed.get(tabId) !== mine)
        throw new Error("this dialog action is no longer the tab's current one");
    };
    let attempted = false;
    try {
      if (frameId !== 0) {
        const [top, child] = await Promise.all([0, frameId].map((id) => chrome.webNavigation.getFrame({ tabId, frameId: id })));
        if (!top || !child?.documentId || new URL(top.url).origin === "null" || new URL(top.url).origin !== new URL(child.url).origin) {
          throw new Error("dialog answers require a verified same-origin frame");
        }
        target.documentIds = [child.documentId];
        stillMine();
      }
      attempted = true;
      const pageClock = await disarm(mine);
      if (typeof pageClock === "number")
        mine.skew = pageClock - Date.now();
      stillMine();
      const [relay] = await scripting.executeScript({ target, func: relayDialogsInPage, args: [CH.dialog, CH.dialogOff, mine.expires] });
      if (relay?.result !== true)
        throw new Error("could not confirm dialog relay");
      stillMine();
      if (relay.documentId)
        target.documentIds = [relay.documentId];
      const [page] = await scripting.executeScript({ target, world: "MAIN", func: armDialogsInPage, args: [policy, text, CH.dialog, CH.dialogOff, ARM_TTL_MS, mine.expires + mine.skew, match, codes] });
      if (page?.result !== true)
        throw new Error("could not confirm dialog setup");
      stillMine();
      return { success: true, data: { armed: policy, id: mine.id, ...match === null ? {} : { match: true } } };
    } catch (err) {
      let error = err.message || String(err);
      if (attempted && armed.get(tabId) === mine) {
        try {
          await disarm(mine);
        } catch {
          error += ". Dialog cleanup unverified until the 30 s timeout";
        }
      }
      if (armed.get(tabId) === mine)
        armed.delete(tabId);
      return { success: false, error };
    }
  }
  if (!active || active.frameId !== frameId || action.id !== undefined && action.id !== active.id)
    return { success: false, error: "no matching dialog action to collect" };
  const replaced = async () => {
    const bound = active.target.documentIds?.[0];
    const frame = bound ? await chrome.webNavigation?.getFrame({ tabId, frameId }).catch(() => {
      return;
    }) : undefined;
    if (frame === null && frameId === 0)
      active.closed = true;
    return !active.closed && (frame === null || frame?.documentId !== undefined && frame.documentId !== bound);
  };
  let cleanup;
  let pageReplaced = await replaced();
  const newer = armed.has(tabId) && armed.get(tabId) !== active;
  const cleaned = () => active.log.leftAlone() ? Promise.race([disarm(active), new Promise((_, reject) => setTimeout(() => reject(new Error("a dialog that was left alone may still be open in the browser, waiting for the person")), OPEN_DIALOG_WAIT_MS))]) : disarm(active);
  if (!pageReplaced && !newer && !active.closed)
    try {
      await cleaned();
    } catch (err) {
      pageReplaced = await replaced();
      if (!pageReplaced && !active.closed)
        cleanup = err.message || String(err);
    }
  if (!cleanup && active.expires <= Date.now())
    cleanup = "dialog policy expired";
  const asked = !cleanup && !pageReplaced && !newer && !active.closed;
  for (let i = 0;asked && active.log.waiting() && i < 10; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  if (armed.get(tabId) === active)
    armed.delete(tabId);
  const more = active.log.more(), questions = active.log.questions(), dialogs = active.log.list(), incomplete = asked && !active.log.complete();
  const unknown = cleanup ?? (active.closed ? "the tab closed before its dialogs were collected" : undefined);
  if (unknown && !dialogs.length)
    return { success: false, error: unknown };
  return { success: true, data: { dialogs, ...more ? { more, questions } : {}, ...active.log.uncounted() ? { uncounted: true } : {}, ...pageReplaced ? { pageReplaced } : {}, ...cleanup ? { cleanup } : {}, ...incomplete ? { incomplete } : {} } };
}

// extension/src/background/router.ts
function initializeActionRouter() {
  registerMonitorListeners();
  restorePageCommCaptureConfig();
  registerKeepaliveListeners();
  registerFrameNetCapture();
  registerNavStatus();
  registerDialogRelay();
  registerSessionRuleCleanup();
}
var OS_INPUT_ACTIONS = new Set(["os_click", "os_key", "os_type", "os_move", "os_receipt", "os_detach", "os_return"]);
var SCREENSHOT_ACTIONS = new Set(["screenshot", "screenshot_background", "page_capture", "ocr"]);
var CAPTURE_STREAM_ACTIONS = new Set(["capture_start", "capture_frame", "capture_stop", "canvas_diff"]);
var CANVAS_ACTIONS = new Set([
  "canvas_list",
  "canvas_read",
  "canvas_status",
  "canvas_log",
  "canvas_objects",
  "canvas_model",
  "canvas_routes",
  "canvas_ocr"
]);
var TAB_ACTIONS = new Set([
  "tab_create",
  "tab_close",
  "tab_switch",
  "tab_keepalive",
  "tab_list",
  "tab_duplicate",
  "tab_reload",
  "tab_mute",
  "tab_pin",
  "tab_zoom_get",
  "tab_zoom_set",
  "tab_group",
  "tab_ungroup",
  "tab_move",
  "tab_discard",
  "group_list",
  "group_close"
]);
var WINDOW_ACTIONS = new Set([
  "window_create",
  "window_close",
  "window_focus",
  "window_resize",
  "window_list",
  "window_get_all"
]);
var NAVIGATION_ACTIONS = new Set(["navigate", "go_back", "go_forward", "reload"]);
var COOKIE_ACTIONS = new Set(["cookies_get", "cookies_set", "cookies_delete"]);
var HISTORY_ACTIONS = new Set([
  "history_search",
  "history_visits",
  "history_delete",
  "history_delete_range",
  "history_delete_all"
]);
var BOOKMARK_ACTIONS = new Set([
  "bookmark_tree",
  "bookmark_search",
  "bookmark_create",
  "bookmark_delete",
  "bookmark_update"
]);
var DOWNLOAD_ACTIONS = new Set([
  "downloads_start",
  "downloads_search",
  "downloads_cancel",
  "downloads_pause",
  "downloads_resume"
]);
var SESSION_ACTIONS = new Set(["session_list", "session_restore"]);
var NOTIFICATION_ACTIONS = new Set(["notification_create", "notification_clear"]);
var SEARCH_ACTIONS = new Set(["search_capability", "search_query"]);
var BROWSING_DATA_ACTIONS = new Set(["browsing_data_remove"]);
var HEADER_ACTIONS = new Set(["headers_modify", "headers_modify_scoped"]);
var EVALUATE_ACTIONS = new Set(["evaluate"]);
var BINARY_SINK_ACTIONS = new Set(["binary_sink_save"]);
var STYLE_ACTIONS = new Set(["style_inject", "style_remove"]);
var FRAME_ACTIONS = new Set(["frames_list", "frames_read_tree", "frames_find"]);
var META_ACTIONS = new Set(["status", "reload_extension", "capabilities", "cdp_tree", "brand_set_tab_group", "context_set"]);
var PASSIVE_NET_ACTIONS = new Set([
  "net_log",
  "net_clear",
  "net_headers",
  "net_capture",
  "sse_log",
  "sse_streams",
  "sse_chunk",
  "set_net_overrides",
  "clear_net_overrides",
  "page_comm_log",
  "page_comm_clear",
  "page_comm_enable",
  "page_comm_disable",
  "page_comm_status"
]);
var CDP_NETWORK_ACTIONS = new Set(["network_intercept", "network_log", "network_override"]);
var PASSKEY_ACTIONS = new Set(["passkey_check", "passkey_attach", "passkey_reply", "passkey_detach"]);
var MONITOR_ACTIONS = new Set(["monitor_start", "monitor_stop", "monitor_status", "monitor_pause", "monitor_resume"]);
var POWER_IDLE_ACTIONS = new Set(["keepawake", "idle_state"]);
var SCENE_ACTIONS = new Set([
  "scene_list",
  "scene_click",
  "scene_dblclick",
  "scene_select",
  "scene_hit",
  "scene_selected",
  "scene_text",
  "scene_insert",
  "scene_cursor_to",
  "scene_cursor",
  "scene_slide_list",
  "scene_slide_goto",
  "scene_slide_current",
  "scene_notes",
  "scene_render",
  "scene_zoom",
  "scene_profile"
]);
var LATE_TIMERS_MAX_MS = 1200;
async function routeAction(action, tabId) {
  if (OS_INPUT_ACTIONS.has(action.type))
    return handleOsInputActions(action, tabId);
  if (action.type === "wait_condition")
    return waitCondition(tabId, action, action.frameId);
  if (action.type === "wait_stable") {
    return waitStable(tabId, action.ms || undefined, action.timeout || undefined, action.frameId);
  }
  if (action.type === "late_timers")
    return Promise.race([sendToContentScriptOnce(tabId, action, action.frameId), new Promise((done) => setTimeout(done, LATE_TIMERS_MAX_MS, { success: true }))]);
  if (PASSKEY_ACTIONS.has(action.type))
    return handlePasskeyActions(action, tabId);
  if (SCREENSHOT_ACTIONS.has(action.type))
    return handleScreenshotActions(action, tabId);
  if (CAPTURE_STREAM_ACTIONS.has(action.type))
    return handleCaptureStreamActions(action, tabId);
  if (CANVAS_ACTIONS.has(action.type))
    return handleCanvasActions(action, tabId);
  if (TAB_ACTIONS.has(action.type))
    return handleTabActions(action, tabId);
  if (WINDOW_ACTIONS.has(action.type))
    return handleWindowActions(action, tabId);
  if (NAVIGATION_ACTIONS.has(action.type))
    return handleNavigationActions(action, tabId);
  if (action.type === "nav_status")
    return handleNavStatus(action, tabId);
  if (action.type === "dialog_arm" || action.type === "dialog_collect")
    return handleDialogActions(action, tabId);
  if (COOKIE_ACTIONS.has(action.type))
    return handleCookieActions(action, tabId);
  if (HISTORY_ACTIONS.has(action.type))
    return handleHistoryActions(action, tabId);
  if (BOOKMARK_ACTIONS.has(action.type))
    return handleBookmarkActions(action, tabId);
  if (DOWNLOAD_ACTIONS.has(action.type))
    return handleDownloadActions(action, tabId);
  if (SESSION_ACTIONS.has(action.type))
    return handleSessionActions(action, tabId);
  if (NOTIFICATION_ACTIONS.has(action.type))
    return handleNotificationActions(action, tabId);
  if (SEARCH_ACTIONS.has(action.type))
    return handleSearchActions(action, tabId);
  if (BROWSING_DATA_ACTIONS.has(action.type))
    return handleBrowsingDataActions(action, tabId);
  if (HEADER_ACTIONS.has(action.type))
    return handleHeaderActions(action, tabId);
  if (EVALUATE_ACTIONS.has(action.type))
    return handleEvaluateActions(action, tabId);
  if (BINARY_SINK_ACTIONS.has(action.type))
    return handleBinarySinkActions(action, tabId);
  if (STYLE_ACTIONS.has(action.type))
    return handleStyleActions(action, tabId);
  if (FRAME_ACTIONS.has(action.type))
    return handleFrameActions(action, tabId);
  if (META_ACTIONS.has(action.type))
    return handleMetaActions(action, tabId);
  if (PASSIVE_NET_ACTIONS.has(action.type))
    return handlePassiveNetActions(action, tabId);
  if (CDP_NETWORK_ACTIONS.has(action.type))
    return handleCdpNetworkActions(action, tabId);
  if (MONITOR_ACTIONS.has(action.type))
    return handleMonitorActions(action, tabId);
  if (POWER_IDLE_ACTIONS.has(action.type))
    return handlePowerIdleActions(action);
  const contentResult = await sendToContentScript(tabId, action, action.frameId);
  const explicitScene = action.type === "scene_click" && action.os === true;
  if (!explicitScene && ["click", "click_selector", "scene_click"].includes(action.type) && contentResult.success && contentResult.warning?.includes("no DOM change")) {
    const next = action.type === "scene_click" ? `interceptor scene click --trusted ${action.id ?? "<id>"}` : `interceptor click --trusted ${contentResult.refId ?? action.ref ?? action.index ?? "<ref>"}`;
    return { ...contentResult, warning: `no DOM change after click; no trusted click was sent. If the site needs trusted events: ${next}`, tabId };
  }
  if (explicitScene && contentResult.success) {
    const click = (await extensionOsInputSupport(action.osInput)).click;
    if (!click.available) {
      return { success: false, error: click.reason, delivered: false };
    }
    const resolvedAt = typeof contentResult.data === "object" && contentResult.data ? contentResult.data.at : undefined;
    const osResult = await handleOsInputActions({
      ...action,
      type: "os_click",
      ref: contentResult.refId ?? action.ref,
      x: resolvedAt?.x ?? action.x,
      y: resolvedAt?.y ?? action.y
    }, tabId);
    if (osResult.success) {
      return {
        success: true,
        data: {
          ...typeof osResult.data === "object" && osResult.data || {},
          escalated: {
            from: "explicit",
            to: "os_click",
            reason: "scene click requested trusted input"
          }
        },
        tabId
      };
    }
    return {
      success: false,
      error: "trusted scene click failed",
      data: {
        diagnostics: {
          layers_tried: ["os_click"],
          reason: "trusted scene click failed",
          os_error: osResult.error,
          suggestion: typeof osResult.data === "object" && osResult.data && osResult.data.hint || "verify element is interactive and Chrome window is visible"
        }
      }
    };
  }
  if (!contentResult.success && contentResult.error) {
    contentResult.data = {
      ...typeof contentResult.data === "object" && contentResult.data ? contentResult.data : {},
      diagnostics: {
        layer_tried: "content_script",
        reason: contentResult.error,
        suggestion: action.type === "click" ? "try: interceptor click --trusted " + (action.ref || action.index || "") : action.type === "scene_click" ? "try: interceptor scene click --trusted " + (action.id || "") : undefined
      }
    };
  }
  return contentResult;
}

// extension/src/background/no-tab-actions.ts
var NO_TAB_ACTIONS = new Set([
  "status",
  "reload_extension",
  "context_set",
  "tab_create",
  "tab_list",
  "window_create",
  "window_close",
  "window_focus",
  "window_resize",
  "window_list",
  "window_get_all",
  "history_search",
  "history_delete_all",
  "bookmark_tree",
  "bookmark_search",
  "bookmark_create",
  "downloads_search",
  "browsing_data_remove",
  "session_list",
  "session_restore",
  "notification_create",
  "notification_clear",
  "search_capability",
  "monitor_status",
  "monitor_start",
  "monitor_pause",
  "monitor_resume",
  "monitor_stop",
  "brand_set_tab_group",
  "group_list",
  "group_close",
  "keepawake",
  "idle_state",
  "passkey_attach",
  "passkey_reply",
  "passkey_detach",
  "capabilities"
]);
function needsTab(type) {
  return !NO_TAB_ACTIONS.has(type);
}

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

// extension/src/background/resolve-tab.ts
function resolveWorkingTabId(msgTabId, actionTabId) {
  if (typeof actionTabId === "number" && !Number.isNaN(actionTabId))
    return actionTabId;
  return msgTabId;
}

// extension/src/background/message-dispatch.ts
var MESSAGE_QUEUE_CAP = 50;
var messageQueue = [];
var EXT_REQUEST_TIMEOUT_MS = 180000;
var EXT_LONG_REQUEST_TIMEOUT_MS = 600000;
var pendingRequests = new Map;
function resolveGroupDispatchScope(action) {
  const label = typeof action.group === "string" && action.group.length > 0 ? action.group : undefined;
  const soft = label !== undefined && action.groupSoft === true;
  return { label, soft, hard: label !== undefined && !soft && action.anyTab !== true };
}
async function managedTabGateError(tabId, groupLabel, groupHard) {
  try {
    const owner = transferringTabOwner(tabId);
    if (owner)
      return `group '${owner}' transfer in progress; retry after it completes`;
    if (groupHard) {
      const inNamed = await isTabInNamedGroup(tabId, groupLabel);
      return inNamed ? null : `tab ${tabId} is not in group '${groupLabel}' — pass the owning group, or --any-tab to bypass`;
    }
    const inAny = await isTabInAnyManagedGroup(tabId);
    return !inAny && anyManagedGroupKnown() ? `tab ${tabId} is not in the interceptor group — use 'interceptor tab new' to create managed tabs` : null;
  } catch {
    const groupArg = groupHard && groupLabel ? ` --group ${groupLabel}` : "";
    return `tab ${tabId} is unavailable; run 'interceptor tabs${groupArg}' to refresh tab IDs and retry`;
  }
}
async function foreignGroupError(tabId, label) {
  if (!hasTabGroupApi())
    return null;
  await readoptNamedGroups();
  if (!await managedTabGateError(tabId, label, true))
    return null;
  return transferringTabOwner(tabId) || await isTabInAnyManagedGroup(tabId).catch(() => true) ? `tab ${tabId} is in another group than '${label}', and --any-tab does not take a secret there; nothing was typed. Pass the owning group` : null;
}
function softFallbackError(actionType, label, tabId, host) {
  if (isReadAction(actionType))
    return null;
  return `your session group '${label}' has no tabs, so this would act on the tab the user is viewing (${tabId}, ${host}). Open a page first (interceptor open <url>), or pass --any-tab if the user asked you to act on that tab.`;
}
function softFallbackGateError(label, tabId, host) {
  return `your session group '${label}' has no tabs, and the tab the user is viewing (${tabId}, ${host}) is not an Interceptor tab. Open a page first (interceptor open <url>), or pass --any-tab if the user asked you to read that tab.`;
}
function softFallbackNote(tabId, host) {
  return `reading the active tab ${tabId} (${host}), which is not one of this session's tabs; run 'interceptor open <url>' to work in your own tab`;
}
var SESSION_LABEL_RE = /^s-[0-9a-f]{16}$/;
function foreignSessionCloseError(kind, owner, caller, target) {
  if (!owner || owner === caller || !SESSION_LABEL_RE.test(owner))
    return null;
  return kind === "group" ? `group '${owner}' belongs to another agent session that may still be working (yours is '${caller}'). Leave it. Close your own with 'interceptor group close'; pass --any-tab only if the user named this group` : `tab ${target} belongs to another agent session's group '${owner}' (yours is '${caller}'). Leave it to that agent; pass --any-tab only if the user named this tab`;
}
async function tabHost(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab.url)
      return "unknown page";
    const url = new URL(tab.url);
    return url.host || url.protocol;
  } catch {
    return "unknown page";
  }
}
function activeTabKey2(group) {
  return group ? `activeTabId:${group}` : "activeTabId";
}
async function getActiveTabId(group) {
  const storage = chrome.storage;
  const area = storage.session ?? chrome.storage.local;
  const key = activeTabKey2(group);
  const stored = await area.get(key);
  return stored[key];
}
async function setActiveTabId(tabId, group) {
  const storage = chrome.storage;
  const area = storage.session ?? chrome.storage.local;
  await area.set({ [activeTabKey2(group)]: tabId });
}
function drainMessageQueue() {
  while (messageQueue.length > 0) {
    const queued = messageQueue.shift();
    handleDaemonMessage(queued);
  }
}
function noActiveTabError(windowCount) {
  return windowCount === 0 ? "no browser window is open in this profile — 'interceptor open <url>' creates one in the background" : "no active tab";
}
async function handleDaemonMessage(msg) {
  if (!msg.action || !msg.id)
    return;
  if (activeTransport === "none") {
    if (messageQueue.length >= MESSAGE_QUEUE_CAP) {
      const evicted = messageQueue.shift();
      if (evicted.id) {
        sendToHost({ id: evicted.id, result: { success: false, error: "message queue full — daemon not connected" } });
      }
    }
    if (messageQueue.length >= MESSAGE_QUEUE_CAP / 2) {
      console.warn(`message queue at ${messageQueue.length}/${MESSAGE_QUEUE_CAP}`);
    }
    messageQueue.push(msg);
    connectToHost();
    connectWsChannel();
    return;
  }
  const respondViaWsEarly = !!msg._viaWs;
  if (pendingRequests.has(msg.id)) {
    sendToHost({ id: msg.id, result: { success: false, error: "duplicate request ID" } }, respondViaWsEarly);
    return;
  }
  const requestTimeoutMs = msg.action.type === "binary_sink_save" ? EXT_LONG_REQUEST_TIMEOUT_MS : EXT_REQUEST_TIMEOUT_MS;
  const requestTimer = setTimeout(() => {
    const req = pendingRequests.get(msg.id);
    pendingRequests.delete(msg.id);
    sendToHost({ id: msg.id, result: { success: false, error: "extension timeout" } }, req?.viaWs);
  }, requestTimeoutMs);
  const startTime = Date.now();
  const shortId = msg.id.slice(0, 8);
  const respondViaWs = !!msg._viaWs;
  console.log(`[${shortId}] executing ${msg.action.type} (via ${respondViaWs ? "ws" : "native"})`);
  pendingRequests.set(msg.id, {
    action: msg.action.type,
    tabId: msg.tabId,
    timestamp: startTime,
    timer: requestTimer,
    viaWs: respondViaWs
  });
  const action = msg.action;
  let tabId = resolveWorkingTabId(msg.tabId, action.tabId);
  let reopenNote;
  const fail = (error) => {
    clearTimeout(requestTimer);
    pendingRequests.delete(msg.id);
    sendToHost({ id: msg.id, result: { success: false, error, ...action.sensitive === true ? { delivered: false } : {} } }, respondViaWs);
  };
  const { label: groupLabel, soft: groupSoft, hard: groupHard } = resolveGroupDispatchScope(action);
  if (groupLabel && !GROUP_LABEL_RE.test(groupLabel)) {
    fail(`invalid group label '${groupLabel}' — must match [A-Za-z0-9_-]{1,32}`);
    return;
  }
  if (!tabId && needsTab(action.type)) {
    tabId = await getActiveTabId(groupLabel);
    if (tabId && groupHard) {
      let stillInGroup = false;
      try {
        stillInGroup = await isTabInNamedGroup(tabId, groupLabel);
      } catch {}
      if (!stillInGroup)
        tabId = undefined;
    } else if (tabId && groupSoft) {
      try {
        await chrome.tabs.get(tabId);
      } catch {
        tabId = undefined;
      }
    }
  }
  if (!tabId && needsTab(action.type) && groupLabel) {
    let groupId;
    try {
      groupId = await ensureNamedGroup(groupLabel);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      return;
    }
    if (groupId !== -1) {
      const groupTabs = await chrome.tabs.query({ groupId });
      const candidate = groupTabs.filter((t) => typeof t.id === "number").sort((a, b) => b.id - a.id)[0];
      tabId = candidate?.id;
    }
    if (!tabId && groupHard) {
      const reaped = await lastReapedUrl(groupLabel);
      if (reaped) {
        const created = await handleTabActions({ type: "tab_create", url: reaped.url, group: groupLabel, reuse: false }, -1).catch(() => null);
        const newId = created?.data?.tabId;
        if (created?.success && typeof newId === "number" && await reopenFloor(groupLabel) >= reaped.closedAt) {
          await chrome.tabs.remove(newId).catch(() => {
            return;
          });
        } else if (created?.success && typeof newId === "number") {
          await setReopenFloor(groupLabel);
          await waitForTabLoad(newId).catch(() => {
            return;
          });
          const note = `group '${groupLabel}' was closed by the idle timer ${reaped.minutesAgo} min ago and its last page was reopened in background tab ${newId} (page state from before is gone)`;
          if (!isReadAction(action.type)) {
            fail(`${note}. Nothing was clicked or typed: read the page first (interceptor read), since refs from before do not exist on it.`);
            return;
          }
          tabId = newId;
          reopenNote = note;
        }
      }
    }
    if (!tabId && groupHard) {
      fail(`group '${groupLabel}' has no tabs. Open one with 'interceptor open <url> --group ${groupLabel}'.`);
      return;
    }
  }
  let softFallback;
  let softFallbackRefusal;
  let softFallbackTab = false;
  if (!tabId && needsTab(action.type)) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    tabId = activeTab?.id;
    if (tabId && groupSoft && hasTabGroupApi()) {
      softFallbackTab = true;
      if (action.anyTab !== true && !TAB_FREE_ACTIONS.has(action.type)) {
        const host = await tabHost(tabId);
        const refusal = softFallbackError(action.type, groupLabel, tabId, host);
        if (refusal) {
          fail(refusal);
          return;
        }
        softFallback = softFallbackNote(tabId, host);
        softFallbackRefusal = softFallbackGateError(groupLabel, tabId, host);
      }
    }
  }
  if (!tabId && needsTab(action.type)) {
    const windows = await chrome.windows.getAll().catch(() => null);
    fail(noActiveTabError(windows ? windows.length : null));
    return;
  }
  const moveTabId = action.type === "window_create" && typeof action.moveTabId === "number" ? action.moveTabId : undefined;
  if (moveTabId !== undefined)
    tabId = moveTabId;
  let switchBack = false;
  if (tabId && (needsTab(action.type) || moveTabId !== undefined) && !action.anyTab) {
    const membershipError = await managedTabGateError(tabId, groupLabel, groupHard);
    if (membershipError) {
      switchBack = action.type === "tab_switch" && await consumeSwitchBack(tabId, groupLabel);
      const ownDialogs = action.type === "dialog_collect" && holdsDialogAction(tabId, action.id);
      if (ownDialogs)
        action.keepTarget = true;
      if (!switchBack && !ownDialogs) {
        fail(softFallbackRefusal ?? membershipError);
        return;
      }
    }
  }
  if (tabId && action.sensitive === true) {
    const outside = action.anyTab === true && groupLabel && !groupSoft ? await foreignGroupError(tabId, groupLabel) : null;
    const moved = typeof action.checkedTab === "number" && action.checkedTab !== tabId ? `the page was checked in tab ${action.checkedTab}, and the text would go to tab ${tabId}; nothing was typed. Name the tab with --tab` : null;
    if (outside ?? moved) {
      fail(outside ?? moved);
      return;
    }
  }
  if (groupSoft && action.anyTab !== true && hasTabGroupApi() && (action.type === "group_close" || action.type === "tab_close" || moveTabId !== undefined)) {
    let refusal = null;
    if (action.type === "group_close") {
      const label = typeof action.label === "string" ? action.label : null;
      try {
        if (label && await ensureNamedGroup(label) !== -1)
          refusal = foreignSessionCloseError("group", label, groupLabel, label);
        else if (label && (await popupsOf(label)).length > 0)
          refusal = foreignSessionCloseError("group", label, groupLabel, label);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
        return;
      }
    } else {
      const closeId = moveTabId ?? (action.tabId || tabId);
      try {
        const tab = await chrome.tabs.get(closeId);
        await readoptNamedGroups();
        refusal = foreignSessionCloseError("tab", transferringTabOwner(closeId) ?? labelForGroupId(tab.groupId) ?? await popupOwner(closeId) ?? null, groupLabel, closeId);
      } catch {}
    }
    if (refusal) {
      fail(refusal);
      return;
    }
  }
  if (tabId && !switchBack && !softFallbackTab && action.keepTarget !== true)
    setActiveTabId(tabId, groupLabel);
  if (SENSITIVE_ACTIONS.has(action.type) && tabId && action.expectedUrl) {
    const urlErr = await verifyTabUrl(tabId, action.expectedUrl);
    if (urlErr) {
      clearTimeout(requestTimer);
      pendingRequests.delete(msg.id);
      sendToHost({ id: msg.id, result: { success: false, error: urlErr, tabId } }, respondViaWs);
      return;
    }
  }
  if (needsTab(action.type) || action.type === "tab_create")
    recordGroupActivity(groupLabel ?? "");
  try {
    const result = await routeAction(action, tabId);
    if (tabId)
      result.tabId = tabId;
    if (softFallback && result.success)
      result.warning = result.warning ? `${softFallback}; ${result.warning}` : softFallback;
    if (reopenNote && result.success)
      result.warning = result.warning ? `${reopenNote}; ${result.warning}` : reopenNote;
    clearTimeout(requestTimer);
    pendingRequests.delete(msg.id);
    console.log(`[${shortId}] complete ${action.type} ${Date.now() - startTime}ms`);
    sendToHost({ id: msg.id, result }, respondViaWs);
  } catch (err) {
    clearTimeout(requestTimer);
    pendingRequests.delete(msg.id);
    console.error(`[${shortId}] error ${action.type} ${Date.now() - startTime}ms: ${err.message}`);
    sendToHost({ id: msg.id, result: { success: false, error: err.message, tabId } }, respondViaWs);
  }
}

// extension/src/background/safe-port-post.ts
function safePortPost(port, msg) {
  if (!port)
    return { posted: false, error: "no port" };
  try {
    port.postMessage(msg);
    return { posted: true };
  } catch (err) {
    try {
      port.disconnect?.();
    } catch {}
    return { posted: false, error: err.message };
  }
}

// extension/src/background/native-port-lifecycle.ts
function safeNativePortPost(port, msg) {
  return safePortPost(port, msg);
}
function safeNativePortPing(port) {
  return safeNativePortPost(port, { type: "ping" });
}
function safeNativePortDisconnect(port) {
  if (!port?.disconnect)
    return { disconnected: false, error: "no disconnect" };
  try {
    port.disconnect();
    return { disconnected: true };
  } catch (err) {
    return { disconnected: false, error: err.message };
  }
}

// extension/src/background/pending-request-recovery.ts
function recoverPendingRequestsAfterNativeDisconnect(pending, deliver, clearTimer = clearTimeout, logError = console.error) {
  let recovered = 0;
  let failed = 0;
  for (const [id, req] of pending) {
    clearTimer(req.timer);
    logError(`orphaned request ${id} (${req.action}) — native port disconnected`);
    const delivery = deliver({ id, result: { success: false, error: "native port disconnected" } });
    if (delivery === "failed") {
      failed += 1;
      logError(`final delivery failure for orphaned request ${id} (${req.action})`);
    } else {
      recovered += 1;
    }
  }
  return { recovered, failed };
}

// extension/src/background/reconnect-lifecycle.ts
var INITIAL_RECONNECT_DELAY_MS = 1000;
var MAX_RECONNECT_DELAY_MS = 30000;
var RECONNECT_JITTER_RATIO = 0.3;
function delayWithJitter(delayMs, random = Math.random, jitterRatio = RECONNECT_JITTER_RATIO) {
  return delayMs + random() * delayMs * jitterRatio;
}
function nextReconnectDelay(delayMs, maxMs = MAX_RECONNECT_DELAY_MS) {
  return Math.min(delayMs * 2, maxMs);
}

// extension/src/background/context-registration.ts
function registrationControlType(msg) {
  const candidate = msg;
  if (!candidate || typeof candidate.type !== "string")
    return null;
  if (candidate.type === "context_registered" || candidate.type === "context_conflict")
    return candidate.type;
  return null;
}
function getBadgeApi(chromeApi) {
  const api = chromeApi.action ?? chromeApi.browserAction;
  if (!api || typeof api.setBadgeText !== "function")
    return null;
  return api;
}
function ignoreAsyncResult(result) {
  if (result && typeof result.catch === "function") {
    result.catch((err) => console.error("action badge update failed:", err));
  }
}
function updateContextBadge(chromeApi, details) {
  const api = getBadgeApi(chromeApi);
  if (!api)
    return false;
  ignoreAsyncResult(api.setBadgeText({ text: details.text ?? "" }));
  if (details.color && api.setBadgeBackgroundColor) {
    ignoreAsyncResult(api.setBadgeBackgroundColor({ color: details.color }));
  }
  return true;
}
function setContextConflictBadge(chromeApi) {
  return updateContextBadge(chromeApi, { text: "!", color: "#e53e3e" });
}
function clearContextConflictBadge(chromeApi) {
  return updateContextBadge(chromeApi, { text: "" });
}

// extension/src/background/safari-native-relay.ts
var SAFARI_NATIVE_RELAY_APPLICATION_ID = "com.interceptor.safari";
var SAFARI_NATIVE_RELAY_MESSAGE_TYPE = "interceptor_safari_relay";
var SAFARI_NATIVE_RELAY_QUEUE_CAP = 50;
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function defaultSleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class SafariNativeRelayClient {
  runtime;
  contextId;
  waitMilliseconds;
  onMessage;
  onConnectionChange;
  onError;
  sleep;
  outbound = [];
  once = [];
  running = false;
  constructor(options) {
    this.runtime = options.runtime;
    this.contextId = options.contextId;
    this.waitMilliseconds = Math.max(100, Math.min(options.waitMilliseconds ?? 1000, 5000));
    this.onMessage = options.onMessage;
    this.onConnectionChange = options.onConnectionChange ?? (() => {});
    this.onError = options.onError ?? (() => {});
    this.sleep = options.sleep ?? defaultSleep;
  }
  enqueue(message) {
    if (this.outbound.length >= SAFARI_NATIVE_RELAY_QUEUE_CAP) {
      this.outbound.shift();
      this.onError(new Error("Safari native relay outbound queue full; dropped oldest message"));
    }
    this.outbound.push(message);
  }
  sendOnce(message, lost) {
    this.once.push({ message, lost });
  }
  start() {
    if (this.running)
      return;
    this.running = true;
    this.runLoop();
  }
  stop() {
    this.running = false;
  }
  async exchangeOnce() {
    const once = this.once.splice(0);
    try {
      return await this.exchange(once.map(({ message }) => message));
    } catch (error) {
      for (const { lost } of once)
        lost();
      throw error;
    }
  }
  async exchange(once) {
    const outboundCount = this.outbound.length;
    const response = await this.sendNativeMessage({
      type: SAFARI_NATIVE_RELAY_MESSAGE_TYPE,
      contextId: this.contextId,
      outbound: [...this.outbound.slice(0, outboundCount), ...once],
      waitMilliseconds: this.waitMilliseconds
    });
    if (!isRecord(response))
      throw new Error("Safari native relay returned an invalid response");
    const reply = response;
    if (typeof reply.error === "string" && reply.error.length > 0) {
      throw new Error(reply.error);
    }
    if (outboundCount > 0)
      this.outbound.splice(0, outboundCount);
    const messages = Array.isArray(reply.messages) ? reply.messages : [];
    for (const message of messages)
      await this.onMessage(message);
    return { connected: reply.connected === true, received: messages.length };
  }
  async runLoop() {
    let retryDelay = 250;
    while (this.running) {
      try {
        const result = await this.exchangeOnce();
        this.onConnectionChange(result.connected);
        retryDelay = 250;
        if (!result.connected)
          await this.sleep(retryDelay);
      } catch (error) {
        const relayError = error instanceof Error ? error : new Error(String(error));
        this.onConnectionChange(false);
        this.onError(relayError);
        await this.sleep(retryDelay);
        retryDelay = Math.min(retryDelay * 2, 5000);
      }
    }
  }
  sendNativeMessage(message) {
    const sendNativeMessage = this.runtime.sendNativeMessage;
    if (typeof sendNativeMessage !== "function") {
      return Promise.reject(new Error("Safari runtime.sendNativeMessage is unavailable"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const succeed = (value) => {
        if (settled)
          return;
        settled = true;
        resolve(value);
      };
      const fail = (error) => {
        if (settled)
          return;
        settled = true;
        reject(error instanceof Error ? error : new Error(String(error)));
      };
      const callback = (response) => {
        const lastError = this.runtime.lastError;
        if (lastError?.message)
          fail(new Error(lastError.message));
        else
          succeed(response);
      };
      try {
        const maybePromise = sendNativeMessage.call(this.runtime, SAFARI_NATIVE_RELAY_APPLICATION_ID, message, callback);
        if (maybePromise && typeof maybePromise.then === "function") {
          maybePromise.then(succeed, fail);
        }
      } catch (error) {
        fail(error);
      }
    });
  }
}

// extension/src/background/transport.ts
var nativePort = null;
var activeTransport = "none";
var isConnecting = false;
var nativeReconnectDelay = INITIAL_RECONNECT_DELAY_MS;
var wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS;
var nativeReconnectTimer = null;
var wsReconnectTimer = null;
var wsChannel = null;
var wsReady = false;
var lastNativeError;
var safariNativeConnecting = false;
var wsKeepalive = { keepalivesSinceAck: 0, ackSupported: false };
var wsKeepAliveTimer = null;
var keepalivePongTimer = null;
var pendingHandshakePort = null;
var lastNativeActivityAt = 0;
onWsPortChange(() => {
  if (wsChannel)
    closeWsForReconnect(wsChannel);
});
restoreWsPort();
var configuredContextId = null;
var forceWebSocketTransport = false;
var WebSocketImpl = globalThis.WebSocket;
var safariNativeRelayEnabled = false;
var safariNativeRelayClient = null;
var FIRST_PONG_WAIT_MS = 2000;
var WS_KEEPALIVE_MISS_LIMIT = 2;
var OUTBOUND_RECOVERY_QUEUE_CAP = 50;
var outboundRecoveryQueue = [];
var isSafariBuild = () => safariNativeRelayEnabled;
function connectionSnapshot() {
  if (activeTransport !== "none") {
    return { state: "connected", transport: activeTransport };
  }
  const wsConnecting = !!wsChannel && wsChannel.readyState === WebSocketImpl.CONNECTING;
  if (isConnecting || wsConnecting || safariNativeConnecting)
    return { state: "connecting" };
  return { state: "disconnected", ...lastNativeError ? { nativeError: lastNativeError } : {} };
}
function nativeErrorMessage(error) {
  if (error instanceof Error)
    return error.message;
  if (typeof error === "string")
    return error;
  if (error && typeof error === "object" && typeof error.message === "string") {
    return error.message;
  }
  return;
}
function markTransportSucceeded(transport) {
  activeTransport = transport;
  lastNativeError = undefined;
}
function describeMessage(msg) {
  const it = msg;
  return JSON.stringify({ type: it?.type, id: it?.id, action: it?.action?.type });
}
function emitEvent(event, data = {}) {
  sendToHost({ type: "event", event, ...data });
}
function clearNativeStateFor(port) {
  if (port && pendingHandshakePort === port)
    settleProof();
  else if (port && nativePort === port)
    doubtProof();
  if (nativePort === port)
    nativePort = null;
  if (pendingHandshakePort === port)
    pendingHandshakePort = null;
  if (activeTransport === "native")
    activeTransport = "none";
}
function disconnectNativePort(port) {
  if (!port)
    return;
  safeNativePortDisconnect(port);
  if (keepalivePongTimer) {
    clearTimeout(keepalivePongTimer);
    keepalivePongTimer = null;
  }
  clearNativeStateFor(port);
}
function hasNativeMessaging() {
  if (forceWebSocketTransport)
    return false;
  if (globalThis.INTERCEPTOR_FORCE_WS)
    return false;
  return typeof chrome.runtime.connectNative === "function";
}
function postNative(msg, port = nativePort) {
  if (!port)
    return false;
  const res = safeNativePortPost(port, msg);
  if (res.posted)
    return true;
  console.error("nativePort.postMessage threw (port disconnected before onDisconnect fired):", res.error);
  clearNativeStateFor(port);
  scheduleNativeReconnect();
  return false;
}
function isWsOpen() {
  if (!wsReady || !wsChannel || wsChannel.readyState !== WebSocketImpl.OPEN)
    return false;
  return true;
}
function markWsUnregistered() {
  wsReady = false;
  if (activeTransport === "websocket")
    activeTransport = "none";
}
function markWsRegistered() {
  wsReady = true;
  clearContextConflictBadge(chrome);
  if (activeTransport !== "native") {
    markTransportSucceeded("websocket");
    wsReconnectDelay = INITIAL_RECONNECT_DELAY_MS;
    isConnecting = false;
    console.log("connection ready via ws channel");
    drainMessageQueue();
  }
  drainOutboundRecoveryQueue();
}
function sendWs(msg) {
  const channel = wsChannel;
  if (!wsReady || !channel || channel.readyState !== WebSocketImpl.OPEN)
    return false;
  try {
    channel.send(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}
function extensionVersion() {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return;
  }
}
function builtVersion() {
  return globalThis.location?.pathname.match(/\/background-(\d[\d.]*)\.js$/)?.[1] ?? extensionVersion();
}
var cachedInstallType;
function chromeCall(invoke, map) {
  return new Promise((resolve, reject) => {
    const ret = invoke((...args) => {
      const err = chrome.runtime?.lastError?.message;
      if (err)
        reject(new Error(err));
      else
        resolve(map(...args));
    });
    if (ret && typeof ret.then === "function") {
      ret.then((v) => resolve(map(v)), reject);
    }
  });
}
async function detectInstallType() {
  if (cachedInstallType)
    return cachedInstallType;
  const management = chrome.management;
  const getSelf = management?.getSelf;
  if (typeof getSelf !== "function")
    return;
  try {
    const info = await chromeCall((cb) => getSelf.call(management, cb), (i) => i);
    if (typeof info?.installType === "string")
      cachedInstallType = info.installType;
  } catch {}
  return cachedInstallType;
}
async function extensionIdentity() {
  let extensionId;
  try {
    extensionId = typeof chrome.runtime.id === "string" ? chrome.runtime.id : undefined;
  } catch {}
  return { version: extensionVersion(), builtVersion: builtVersion(), extensionId, installType: await detectInstallType() };
}
var wsRegistrationSeq = 0;
var registered;
async function sendWsRegistration(ws, contextId) {
  markWsUnregistered();
  const seq = ++wsRegistrationSeq;
  const identity = await extensionIdentity();
  const proof = await currentProof(hasNativeMessaging() ? FIRST_PONG_WAIT_MS : 0) ?? globalThis.INTERCEPTOR_BROWSER_PROOF;
  if (seq !== wsRegistrationSeq)
    return true;
  if (wsChannel !== ws || ws.readyState !== WebSocketImpl.OPEN)
    return false;
  try {
    ws.send(JSON.stringify({ type: "extension", contextId, ...identity, proof }));
    registered = { ws, proof };
    return true;
  } catch (err) {
    console.error("ws context registration send error:", err);
    return false;
  }
}
function registerAgain(channel, contextId) {
  sendWsRegistration(channel, contextId).then((ok) => {
    if (!ok)
      closeWsForReconnect(channel);
  });
}
function closeWsForReconnect(ws) {
  try {
    ws.close();
  } catch {}
  if (wsChannel !== ws)
    return;
  stopWsKeepAlive();
  markWsUnregistered();
  wsChannel = null;
  scheduleWsReconnect();
}
function enqueueOutboundRecovery(msg) {
  if (outboundRecoveryQueue.length >= OUTBOUND_RECOVERY_QUEUE_CAP) {
    const dropped = outboundRecoveryQueue.shift();
    console.error("final delivery failure for queued outbound message:", describeMessage(dropped));
  }
  outboundRecoveryQueue.push(msg);
  return "queued";
}
function drainOutboundRecoveryQueue() {
  while (outboundRecoveryQueue.length > 0) {
    const msg = outboundRecoveryQueue[0];
    if (!sendWs(msg))
      return;
    outboundRecoveryQueue.shift();
  }
}
function sendToHost(msg, forceWs, allowQueue = false) {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel();
    if (!safariNativeRelayClient) {
      return allowQueue ? enqueueOutboundRecovery(msg) : "failed";
    }
    safariNativeRelayClient.enqueue(msg);
    return "queued";
  }
  if (forceWs) {
    if (sendWs(msg))
      return "sent";
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed";
  }
  if (activeTransport === "native" && nativePort) {
    if (postNative(msg))
      return "sent";
  }
  if (activeTransport === "websocket" && wsReady && wsChannel) {
    if (sendWs(msg))
      return "sent";
    return allowQueue ? enqueueOutboundRecovery(msg) : "failed";
  }
  if (nativePort) {
    if (postNative(msg))
      return "sent";
  }
  if (wsReady && wsChannel) {
    if (sendWs(msg))
      return "sent";
  }
  return allowQueue ? enqueueOutboundRecovery(msg) : "failed";
}
function scheduleWsReconnect() {
  if (wsReconnectTimer)
    return;
  if (wsChannel && (wsChannel.readyState === WebSocketImpl.OPEN || wsChannel.readyState === WebSocketImpl.CONNECTING))
    return;
  const delay = delayWithJitter(wsReconnectDelay);
  wsReconnectTimer = setTimeout(() => {
    wsReconnectTimer = null;
    connectWsChannel();
  }, delay);
  wsReconnectDelay = nextReconnectDelay(wsReconnectDelay);
}
function scheduleNativeReconnect() {
  if (nativeReconnectTimer)
    return;
  if (nativePort || isConnecting)
    return;
  const delay = delayWithJitter(nativeReconnectDelay);
  nativeReconnectTimer = setTimeout(() => {
    nativeReconnectTimer = null;
    connectToHost();
  }, delay);
  nativeReconnectDelay = nextReconnectDelay(nativeReconnectDelay);
}
function connectToHost() {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel();
    return;
  }
  if (!hasNativeMessaging()) {
    if (isWsOpen())
      markTransportSucceeded("websocket");
    else
      connectWsChannel();
    return;
  }
  if (nativePort || isConnecting)
    return;
  isConnecting = true;
  let port;
  try {
    port = chrome.runtime.connectNative("com.interceptor.host");
  } catch (error) {
    lastNativeError = nativeErrorMessage(error);
    isConnecting = false;
    settleProof();
    scheduleNativeReconnect();
    return;
  }
  const handshakeTimer = setTimeout(() => {
    console.error("native host handshake timeout (10s)");
    lastNativeError = "Native host handshake timed out.";
    disconnectNativePort(port);
    scheduleNativeReconnect();
  }, 1e4);
  port.onMessage.addListener((msg) => {
    if (msg.type === "pong") {
      lastNativeActivityAt = Date.now();
      adoptWsPort(msg.wsPort);
      const proof = adoptProof(msg.proof), channel = wsChannel;
      if (proof && channel && registered?.ws === channel && registered.proof !== proof) {
        getOrCreateContextId().then((contextId) => {
          if (wsChannel === channel)
            registerAgain(channel, contextId);
        });
      }
      if (pendingHandshakePort === port) {
        clearTimeout(handshakeTimer);
        pendingHandshakePort = null;
        markTransportSucceeded("native");
        nativeReconnectDelay = INITIAL_RECONNECT_DELAY_MS;
        if (nativeReconnectTimer) {
          clearTimeout(nativeReconnectTimer);
          nativeReconnectTimer = null;
        }
        isConnecting = false;
        console.log("native host connected (pong received)");
        extensionIdentity().then((identity) => {
          if (nativePort === port && activeTransport === "native")
            emitEvent("connection_established", identity);
        });
        drainMessageQueue();
      }
      if (keepalivePongTimer) {
        clearTimeout(keepalivePongTimer);
        keepalivePongTimer = null;
      }
      return;
    }
    lastNativeActivityAt = Date.now();
    handleDaemonMessage(msg);
  });
  port.onDisconnect.addListener(() => {
    const disconnectedPort = port;
    const neverConnected = pendingHandshakePort === port;
    clearTimeout(handshakeTimer);
    isConnecting = false;
    const lastError = chrome.runtime.lastError;
    lastNativeError = nativeErrorMessage(lastError);
    if (lastError)
      console.error("native host disconnected:", lastError.message);
    console.log("connection_lost", lastError?.message);
    clearNativeStateFor(disconnectedPort);
    if (isWsOpen()) {
      markTransportSucceeded("websocket");
      if (neverConnected) {
        scheduleNativeReconnect();
        return;
      }
      console.log("native host down but ws channel active, switching to websocket");
      recoverPendingRequestsAfterNativeDisconnect(pendingRequests, (msg) => sendToHost(msg, true, true));
      pendingRequests.clear();
      scheduleNativeReconnect();
      return;
    }
    recoverPendingRequestsAfterNativeDisconnect(pendingRequests, (msg) => sendToHost(msg, true, true));
    pendingRequests.clear();
    scheduleNativeReconnect();
  });
  nativePort = port;
  pendingHandshakePort = port;
  const ping = safeNativePortPing(port);
  if (!ping.posted) {
    lastNativeError = nativeErrorMessage(ping.error);
    clearTimeout(handshakeTimer);
    clearNativeStateFor(port);
    isConnecting = false;
    scheduleNativeReconnect();
  }
}
function handleControlPlaneMessage(rawMessage, transport) {
  if (!rawMessage || typeof rawMessage !== "object")
    return;
  const msg = rawMessage;
  const controlType = registrationControlType(msg);
  if (controlType === "context_conflict") {
    if (transport === "websocket")
      markWsUnregistered();
    else {
      safariNativeConnecting = false;
      if (activeTransport === "safari-native")
        activeTransport = "none";
    }
    console.error(`[interceptor] context name conflict: '${msg.contextId}' is already registered. Change the context ID in the extension popup.`);
    setContextConflictBadge(chrome);
    return;
  }
  if (controlType === "context_registered") {
    hearSetupWord(transport === "websocket" ? wsChannel : safariNativeRelayClient, msg.setup);
    if (transport === "websocket") {
      markWsRegistered();
    } else {
      markTransportSucceeded("safari-native");
      safariNativeConnecting = false;
      clearContextConflictBadge(chrome);
      drainMessageQueue();
      while (outboundRecoveryQueue.length > 0) {
        safariNativeRelayClient?.enqueue(outboundRecoveryQueue.shift());
      }
    }
    return;
  }
  if (msg.type === "setup_result") {
    if (msg.id)
      setupWaiting.get(msg.id)?.(msg.result ?? null);
    return;
  }
  if (msg.id && msg.action) {
    msg._viaWs = true;
    handleDaemonMessage(msg);
  }
}
function connectSafariNativeRelayChannel() {
  if (!safariNativeRelayEnabled)
    return;
  if (safariNativeRelayClient) {
    safariNativeRelayClient.start();
    return;
  }
  const contextId = configuredContextId;
  if (!contextId) {
    console.error("Safari native relay requires an explicit context id");
    return;
  }
  const runtime = chrome.runtime;
  if (!runtime) {
    console.error("Safari native relay requires chrome.runtime");
    return;
  }
  safariNativeRelayClient = new SafariNativeRelayClient({
    runtime,
    contextId,
    onMessage: (message) => handleControlPlaneMessage(message, "safari-native"),
    onConnectionChange: (connected) => {
      if (!connected) {
        safariNativeConnecting = false;
        if (activeTransport === "safari-native")
          activeTransport = "none";
      }
    },
    onError: (error) => {
      safariNativeConnecting = false;
      console.warn("Safari native relay:", error.message);
    }
  });
  safariNativeConnecting = true;
  safariNativeRelayClient.start();
}
function wsStateOnOpen() {
  return { keepalivesSinceAck: 0, ackSupported: false };
}
function wsStateOnKeepaliveSent(state) {
  return { ...state, keepalivesSinceAck: state.keepalivesSinceAck + 1 };
}
function wsStateOnInboundFrame(state) {
  return { ...state, keepalivesSinceAck: 0 };
}
function wsStateOnAck(state) {
  return { ...state, ackSupported: true };
}
function shouldForceWsReconnect(ackSupported, keepalivesSinceAck, missLimit) {
  return ackSupported && keepalivesSinceAck >= missLimit;
}
function startWsKeepAlive() {
  if (wsKeepAliveTimer)
    clearInterval(wsKeepAliveTimer);
  wsKeepAliveTimer = setInterval(() => {
    const channel = wsChannel;
    if (!channel || channel.readyState !== WebSocketImpl.OPEN) {
      if (wsKeepAliveTimer)
        clearInterval(wsKeepAliveTimer);
      wsKeepAliveTimer = null;
      return;
    }
    if (shouldForceWsReconnect(wsKeepalive.ackSupported, wsKeepalive.keepalivesSinceAck, WS_KEEPALIVE_MISS_LIMIT)) {
      console.error(`ws inbound stale (${wsKeepalive.keepalivesSinceAck} unacked keepalives) — forcing reconnect`);
      closeWsForReconnect(channel);
      return;
    }
    try {
      channel.send(JSON.stringify({ type: "keepalive", timestamp: Date.now() }));
      wsKeepalive = wsStateOnKeepaliveSent(wsKeepalive);
    } catch {}
  }, 20000);
}
function stopWsKeepAlive() {
  if (wsKeepAliveTimer)
    clearInterval(wsKeepAliveTimer);
  wsKeepAliveTimer = null;
}
async function getOrCreateContextId() {
  const legacyConfigured = globalThis.INTERCEPTOR_APP_CONTEXT_ID;
  const configured = configuredContextId ?? legacyConfigured;
  const storage = chrome.storage?.local;
  if (typeof configured === "string" && configured.length > 0) {
    try {
      await storage?.set({ contextId: configured });
    } catch {}
    return configured;
  }
  const stored = storage ? await storage.get("contextId") : {};
  if (stored?.contextId)
    return stored.contextId;
  const id = crypto.randomUUID();
  try {
    await storage?.set({ contextId: id });
  } catch {}
  return id;
}
function connectWsChannel() {
  if (safariNativeRelayEnabled) {
    connectSafariNativeRelayChannel();
    return;
  }
  if (wsChannel && (wsChannel.readyState === WebSocketImpl.OPEN || wsChannel.readyState === WebSocketImpl.CONNECTING))
    return;
  try {
    const ws = new WebSocketImpl(wsEndpoint());
    wsChannel = ws;
    ws.onopen = async () => {
      if (wsChannel !== ws) {
        try {
          ws.close();
        } catch {}
        return;
      }
      markWsUnregistered();
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      wsKeepalive = wsStateOnOpen();
      startWsKeepAlive();
      const contextId = await getOrCreateContextId();
      if (wsChannel !== ws) {
        try {
          ws.close();
        } catch {}
        return;
      }
      if (ws.readyState !== WebSocketImpl.OPEN)
        return;
      if (!await sendWsRegistration(ws, contextId)) {
        closeWsForReconnect(ws);
        return;
      }
      console.log("ws channel connected; context registration requested");
    };
    ws.onmessage = (event) => {
      if (wsChannel !== ws)
        return;
      wsKeepalive = wsStateOnInboundFrame(wsKeepalive);
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : "");
        if (msg?.type === "keepalive_ack") {
          wsKeepalive = wsStateOnAck(wsKeepalive);
          return;
        }
        console.log("ws onmessage:", describeMessage(msg));
        handleControlPlaneMessage(msg, "websocket");
      } catch (err) {
        console.error("ws onmessage error:", err);
      }
    };
    ws.onclose = () => {
      if (wsChannel !== ws)
        return;
      stopWsKeepAlive();
      markWsUnregistered();
      wsChannel = null;
      scheduleWsReconnect();
    };
    ws.onerror = () => {
      if (wsChannel !== ws)
        return;
      stopWsKeepAlive();
      markWsUnregistered();
      wsChannel = null;
      scheduleWsReconnect();
    };
  } catch {
    markWsUnregistered();
    wsChannel = null;
    scheduleWsReconnect();
  }
}
var SETUP_WAIT_MS = 25000;
var setupWord;
var setupWaiting = new Map;
function hearSetupWord(on, word) {
  if (setupWord?.on !== on)
    for (const answer of [...setupWaiting.values()])
      answer(null);
  setupWord = { on, word };
}
function setupState() {
  if (!safariNativeRelayEnabled && !hasNativeMessaging())
    return "none";
  const on = safariNativeRelayEnabled ? activeTransport === "safari-native" && safariNativeRelayClient : isWsOpen() && wsChannel;
  if (!on || setupWord?.on !== on)
    return "connecting";
  const word = setupWord.word;
  return word === undefined ? "old" : word === "ready" || word === "unconfirmed" ? word : "unavailable";
}
function askSetup(install) {
  return new Promise((resolve) => {
    const id = crypto.randomUUID(), message = { type: "setup", id, install };
    const done = (result) => {
      clearTimeout(limit);
      setupWaiting.delete(id);
      resolve(result);
    };
    const limit = setTimeout(() => done(null), SETUP_WAIT_MS);
    setupWaiting.set(id, done);
    if (safariNativeRelayEnabled)
      safariNativeRelayClient.sendOnce(message, () => done(null));
    else if (!sendWs(message))
      done(null);
  });
}
function isOwnPopup(sender) {
  return !!sender && sender.id === chrome.runtime.id && !sender.tab && sender.url === chrome.runtime.getURL("popup.html");
}
async function answerPopup(install) {
  const state = setupState();
  if (state !== "ready")
    return { state };
  return { state, result: await askSetup(typeof install === "string" ? install : undefined) };
}
var lastSwKeepalive = 0;
function registerSwKeepaliveListener() {
  const onMessage = chrome.runtime?.onMessage;
  if (!onMessage?.addListener)
    return;
  onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "interceptor_connection_status") {
      sendResponse(connectionSnapshot());
      return false;
    }
    if (msg?.type === "interceptor_setup") {
      if (!isOwnPopup(sender))
        return false;
      answerPopup(msg.install).then(sendResponse);
      return true;
    }
    if (msg?.type !== "sw_keepalive")
      return false;
    const now = Date.now();
    if (now - lastSwKeepalive < 20000) {
      sendResponse({ leader: false });
    } else {
      lastSwKeepalive = now;
      sendResponse({ leader: true });
    }
    return false;
  });
}
function registerStorageContextListener() {
  const onChanged = chrome.storage?.onChanged;
  if (!onChanged?.addListener)
    return;
  onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.contextId)
      return;
    const newId = changes.contextId.newValue;
    if (typeof newId !== "string" || newId.length === 0)
      return;
    if (!newId || !wsChannel || wsChannel.readyState !== WebSocketImpl.OPEN)
      return;
    registerAgain(wsChannel, newId);
  });
}

// extension/src/background-electron.ts
initializeActionRouter();
registerSwKeepaliveListener();
registerStorageContextListener();
connectWsChannel();
