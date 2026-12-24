// DOM event names shared by the page-world scripts (inject-net, inject-canvas),
// the content script, and background functions that run in the page. A page can
// only hear an event whose name it already knows, so every name starts with one
// random prefix that scripts/build.sh generates per build and passes to every
// extension bundle with --define. Unbuilt sources (tests) use the fixed fallback.
// `__interceptor_trust` is not here: it is a documented public
// property name that user `eval --main` code sets on events (#178).

declare const __INTERCEPTOR_CHANNEL__: string | undefined

const prefix = typeof __INTERCEPTOR_CHANNEL__ === "string" ? __INTERCEPTOR_CHANNEL__ : "icdev"

export const CH = {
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
  // Request events: the listener fills in the detail object it is handed.
  netHello: `${prefix}.nh`,
  pageHello: `${prefix}.ph`,
  canvasHello: `${prefix}.ch`,
  mask: `${prefix}.m`,
  act: `${prefix}.a`,
  keepalive: `${prefix}.k`,
  canvasObserver: `${prefix}.ob`,
  ttPolicy: `${prefix}.t`,
  dialog: `${prefix}.dg`,
  dialogOff: `${prefix}.dx`,
} as const

// Trusted Types policy names (observable in CSP violation reports), unbranded.
export const TT_POLICY_NAME = "tt-e"
export const SINK_TT_POLICY_NAME = "tt-s"
