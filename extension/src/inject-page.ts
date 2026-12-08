import { CH } from "./page-channel"
import { claimRealm, emit, isCrossOriginFrame, natives, on, replaceMethod, wrapApply, wrapGetter } from "./inject-native"
import { installRenderKeepalive, type KeepaliveState } from "./inject-keepalive"
import { installTrustShim } from "./inject-trust"

// What runs in the tab's own frames besides network capture (inject-net.ts):
// the click-trust shim, user activation, render keep-alive, Trusted Types for
// eval, the click and file-drop bridges, and the file-picker shim. None of it
// runs in a frame from another site, and the manifest does not load this file
// in a short list of known third-party widget frames at all, so its padded shells cost them
// no memory. Loaded before inject-net, so the blob: reads
// below use the browser's own fetch and never show in net log.
if (!isCrossOriginFrame() && claimRealm(CH.pageHello)) {
  // Constructors used below, taken before page scripts can replace them.
  const { PointerEvent: NativePointerEvent, MouseEvent: NativeMouseEvent, DragEvent: NativeDragEvent,
    DataTransfer: NativeDataTransfer, File: NativeFile } = window
  const originalFetch = window.fetch

  // Interceptor has acted in this frame: a non-read content action, a bridged
  // click or drop, a tagged event, or `eval --main`. Until then the page reads
  // the browser's own user-activation state.
  let acted = false
  const markActed = (): void => { acted = true }
  on(document, CH.act, markActed, true)

  // Trust overrides — must run before any page bundle captures native getters.
  // Pages tag synthetic events with `event.__interceptor_trust = true` to claim
  // trusted-input semantics. Used to defeat user-activation gates on
  // canvas-rendered editors (Google Docs, Slides, Sheets) where the only path
  // to the editing model is through dispatched InputEvent / MouseEvent.
  //
  // NB: `__interceptor_trust` is a DOCUMENTED PUBLIC CONTRACT — user/agent
  // `eval --main` code sets it by this exact string name (README, AGENTS.md, and
  // the use-cases/ recipes). It is therefore intentionally NOT de-branded here.
  try { installTrustShim(EventTarget.prototype, undefined, { onTagged: markActed }) } catch {}

  // The native getter runs first, so a wrong receiver still throws its own error.
  try {
    const ua = (navigator as Navigator & { userActivation?: object }).userActivation
    if (ua) {
      const proto = Object.getPrototypeOf(ua)
      for (const key of ["isActive", "hasBeenActive"]) {
        wrapGetter(proto, key, (get, self) => {
          const real = natives.apply(get, self, [])
          return acted || real
        })
      }
    }
  } catch {}

  // Render keep-alive hooks: inert until `tab keepalive <id>` sends the
  // keep-alive event. Installed here, before page bundles capture the native
  // rAF / visibility getters.
  let keepalive: KeepaliveState | null = null
  try { keepalive = installRenderKeepalive(window) } catch {}
  on(document, CH.keepalive, (e: CustomEvent) => {
    const d = e.detail as { on?: boolean; ok?: boolean } | null
    if (!keepalive || !d || typeof d !== "object") return
    keepalive.set(d.on === true)
    d.ok = true
  })

  // Trusted Types: a policy is made only when `eval` needs one on a page that
  // enforces Trusted Types, never at page load (a page with a `trusted-types`
  // allowlist reports every policy it refuses to the site).
  // One attempt per name per page: a page that refuses the name reports every
  // refusal to the site, so a refused name is remembered and not tried again.
  const ttPolicies = new Map<string, unknown>()
  on(document, CH.ttPolicy, (e: CustomEvent) => {
    const d = e.detail as { name?: string; policy?: unknown; answered?: boolean } | null
    if (!d || typeof d !== "object" || typeof d.name !== "string") return
    d.answered = true
    const tt = (window as unknown as { trustedTypes?: { createPolicy: (n: string, r: object) => unknown } }).trustedTypes
    if (!tt?.createPolicy) return
    if (!ttPolicies.has(d.name)) {
      let policy: unknown = null
      try { policy = tt.createPolicy(d.name, { createScript: (input: string) => input }) } catch {}
      ttPolicies.set(d.name, policy)
    }
    d.policy = ttPolicies.get(d.name) ?? undefined
  })


  // Main-world gesture dispatch. Synthetic pointer events fired from the content
  // script's ISOLATED world don't drive some frameworks' `pointerdown` handlers
  // (Radix / Floating UI menus open on pointerdown but ignore isolated-world
  // events). The content script bridges here by dispatching the click event on
  // the target; we re-fire the gesture in the MAIN world — where the page's own
  // listeners treat it as a real event — tagging each event trusted, and ack
  // synchronously so the isolated side knows it does not need its legacy
  // fallback dispatch.
  on(document, CH.click, (e: CustomEvent) => {
    const target = e.target as (Element & { focus?: () => void }) | null
    if (!target || typeof (target as Element).dispatchEvent !== "function") return
    markActed()
    const d = (e.detail || {}) as { x?: number; y?: number }
    const base = {
      bubbles: true, cancelable: true, composed: true,
      clientX: d.x ?? 0, clientY: d.y ?? 0,
      button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true,
    }
    const fire = (ev: Event) => {
      (ev as Event & { __interceptor_trust?: boolean }).__interceptor_trust = true
      natives.apply(natives.dispatch, target, [ev])
    }
    try {
      fire(new NativePointerEvent("pointerover", { ...base, buttons: 1 }))
      fire(new NativeMouseEvent("mouseover", { ...base, buttons: 1 }))
      fire(new NativePointerEvent("pointerdown", { ...base, buttons: 1 }))
      fire(new NativeMouseEvent("mousedown", { ...base, buttons: 1 }))
      try { target.focus?.() } catch {}
      fire(new NativePointerEvent("pointerup", { ...base, buttons: 0 }))
      fire(new NativeMouseEvent("mouseup", { ...base, buttons: 0 }))
      fire(new NativeMouseEvent("click", { ...base, buttons: 0 }))
      emit(target, CH.clickAck, undefined, true)
    } catch {}
  }, true)

  // File-drop trust bridge. The content script (ISOLATED) can build a File and
  // fire a drop, but that drop is isTrusted:false — some dropzones reject it.
  // Here in MAIN we re-build the File from the blob: URL it handed us and fire
  // the drag sequence *inside our own realm*, tagged trusted, so the page's own
  // drop listener sees isTrusted:true (the tag only works in the realm that holds
  // the listener shim above). Ack back with {id, ok} so the content
  // side knows whether to fall back to its own isolated dispatch.
  on(document, CH.fileDrop, (e: CustomEvent) => {
    const target = e.target as (Element & { dispatchEvent: (ev: Event) => boolean }) | null
    const d = (e.detail || {}) as { id?: string; blobUrl?: string; name?: string; type?: string; x?: number; y?: number }
    if (!target || !d.id || !d.blobUrl) return
    markActed()
    const ack = (ok: boolean) => emit(target, CH.fileDropAck, { id: d.id, ok }, true)
    ;(async () => {
      try {
        const resp = await natives.apply(originalFetch, window, [d.blobUrl as string]) as Response
        const blob = await resp.blob()
        const file = new NativeFile([blob], d.name || "file", { type: d.type || blob.type || "application/octet-stream" })
        const dt = new NativeDataTransfer()
        dt.items.add(file)
        const base = {
          bubbles: true, cancelable: true, composed: true,
          clientX: d.x ?? 0, clientY: d.y ?? 0,
        }
        const fire = (type: string) => {
          const ev = new NativeDragEvent(type, { ...base, dataTransfer: dt }) as DragEvent & { __interceptor_trust?: boolean }
          ev.__interceptor_trust = true
          natives.apply(natives.dispatch, target, [ev])
        }
        fire("dragenter")
        fire("dragover")
        fire("drop")
        ack(true)
      } catch {
        ack(false)
      }
    })()
  }, true)

  // File System Access API shim. Sites whose "browse" button calls
  // window.showOpenFilePicker() open a native OS panel the browser surface can't
  // drive. The content script stages a file with the stage-file event; the
  // next showOpenFilePicker() call resolves to that file instead of opening the
  // panel. Only installed when the native API exists (Chromium), so we never
  // fake support that would change a page's feature detection. Assignment keeps
  // the native property attributes.
  {
    const stagedFiles: Array<{ blobUrl: string; name: string; type: string }> = []
    let shimInstalled = false
    // Acks only when the shim is in place, so the content script can tell the
    // agent that nothing in this frame will take the file. The ack is an event,
    // not a flag on the detail: Chrome hands this world a copy of a content
    // script's detail, so a flag set here never reaches the content script.
    on(document, CH.stageFile, (e: CustomEvent) => {
      const d = (e.detail || {}) as { blobUrl?: string; name?: string; type?: string }
      if (!shimInstalled || !d.blobUrl) return
      stagedFiles.push({ blobUrl: d.blobUrl, name: d.name || "file", type: d.type || "application/octet-stream" })
      emit(document, CH.stageFileAck)
    })

    try {
      shimInstalled = replaceMethod(window, "showOpenFilePicker", (nativePicker) => wrapApply(nativePicker, (picker, self, args) => {
          const staged = stagedFiles.shift()
          if (!staged) return natives.apply(picker, self, args)
          return (async () => {
            const resp = await natives.apply(originalFetch, window, [staged.blobUrl]) as Response
            const blob = await resp.blob()
            const file = new NativeFile([blob], staged.name, { type: staged.type || blob.type || "application/octet-stream" })
            try { URL.revokeObjectURL(staged.blobUrl) } catch {}
            return [{
              kind: "file",
              name: staged.name,
              getFile: async () => file,
              isSameEntry: async () => false,
              queryPermission: async () => "granted",
              requestPermission: async () => "granted",
            }]
          })()
        }))
    } catch {}
  }
}
