export type Action =
  | { type: "click"; index?: number; ref?: string; x?: number; y?: number }
  | { type: "input_text"; index?: number; ref?: string; text: string; clear?: boolean }
  | { type: "navigate"; url: string }
  | { type: "scroll"; direction: "up" | "down" | "top" | "bottom"; amount?: number }
  | { type: "select_option"; index?: number; ref?: string; value: string }
  | { type: "select_options"; index?: number; ref?: string; values: string[] }
  | { type: "send_keys"; keys: string }
  | { type: "wait"; ms: number }
  | { type: "go_back" }
  | { type: "go_forward" }
  | { type: "extract_text"; index?: number; ref?: string; frameId?: number; maxChars?: number }
  | { type: "extract_markdown"; index?: number; ref?: string; frameId?: number; maxChars?: number }
  | { type: "extract_html"; index?: number; ref?: string; frameId?: number }
  | { type: "evaluate"; code: string; world?: "MAIN" | "ISOLATED" }
  | { type: "screenshot"; format?: "png" | "jpeg" | "webp"; quality?: number; save?: boolean; clip?: { x: number; y: number; width: number; height: number }; element?: number; full?: boolean; target_max_long_edge?: number }
  | { type: "tab_create"; url?: string; reuse?: boolean; reusePolicy?: boolean; active?: boolean; prepareOnly?: boolean }
  | { type: "tab_close"; tabId?: number }
  | { type: "tab_switch"; tabId: number }
  | { type: "tab_list" }
  | { type: "cookies_get"; domain: string }
  | { type: "cookies_set"; cookie: Record<string, unknown> }
  | { type: "cookies_delete"; url: string; name: string }
  | { type: "network_intercept"; patterns: string[]; enabled: boolean }
  | { type: "network_log"; since?: number; limit?: number }
  | { type: "network_override"; enabled: boolean; rules?: NetworkOverrideRule[] }
  | { type: "storage_get"; keys?: string[] }
  | { type: "storage_set"; data: Record<string, unknown> }
  | { type: "headers_modify"; rules: HeaderRule[] }
  | { type: "headers_modify_scoped"; rules: HeaderRule[]; domain: string }
  | { type: "focus"; index?: number; ref?: string; semantic?: { role: string; name: string } }
  | { type: "hover"; index?: number; ref?: string; semantic?: { role: string; name: string }; fromX?: number; fromY?: number; steps?: number }
  | { type: "drag"; index?: number; ref?: string; semantic?: { role: string; name: string }; fromX: number; fromY: number; toX: number; toY: number; steps?: number; duration?: number }
  | { type: "file_upload"; index?: number; ref?: string; fileName?: string; mimeType?: string; dataBase64?: string; dropzone?: boolean; picker?: boolean; uploadId?: string }
  | { type: "file_upload_chunk"; uploadId: string; seq: number; total: number; chunk: string }
  | { type: "keepawake"; on: boolean; level?: "system" | "display" }
  | { type: "idle_state"; detectionInterval?: number }
  | { type: "get_state"; full?: boolean; tabId?: number }
  | { type: "get_a11y_tree"; depth?: number; filter?: "interactive" | "all"; maxChars?: number; includeStyle?: boolean; index?: number; ref?: string; frameId?: number }
  | { type: "diff" }
  | { type: "find_element"; query: string; role?: string; limit?: number; mode?: "hybrid" | "text" | "elements" }
  | { type: "dblclick"; index?: number; ref?: string; semantic?: { role: string; name: string }; name?: string; role?: string; x?: number; y?: number }
  | { type: "rightclick"; index?: number; ref?: string; semantic?: { role: string; name: string }; name?: string; role?: string; x?: number; y?: number }
  | { type: "check"; index?: number; ref?: string; checked?: boolean }
  | { type: "scroll_to"; index?: number; ref?: string }
  | { type: "attr_get"; index?: number; ref?: string; selector?: string; name: string }
  | { type: "attr_set"; index?: number; ref?: string; selector?: string; name: string; value: string }
  | { type: "style_get"; index?: number; ref?: string; selector?: string; property?: string }
  | { type: "rect"; index?: number; ref?: string; selector?: string }
  | { type: "selection_set"; index?: number; ref?: string; start: number; end: number }
  | { type: "status" }
  | { type: "canvas_list" }
  | { type: "canvas_read"; canvasIndex: number; format?: "png" | "jpeg"; quality?: number; region?: { x: number; y: number; width: number; height: number }; webgl?: boolean }
  | { type: "canvas_status" }
  | { type: "canvas_log"; canvasIndex?: number; kinds?: string[]; limit?: number }
  | { type: "canvas_objects"; canvasIndex?: number; kind?: string; limit?: number }
  | { type: "canvas_model"; limit?: number }
  | { type: "canvas_routes"; filter?: string; limit?: number }
  | { type: "canvas_ocr"; canvasIndex: number; region?: { x: number; y: number; width: number; height: number } }
  | { type: "canvas_diff"; image1: string; image2: string; threshold?: number; returnImage?: boolean }
  | { type: "capture_start" }
  | { type: "capture_frame"; format?: "png" | "jpeg"; quality?: number }
  | { type: "capture_stop" }
  | { type: "get_page_dimensions" }
  | { type: "batch"; actions: Action[]; stopOnError?: boolean; timeout?: number }
  | { type: "wait_stable"; ms?: number; timeout?: number }
  | { type: "find_and_click"; name?: string; role?: string; text?: string; x?: number; y?: number }
  | { type: "find_and_type"; name?: string; role?: string; text?: string; inputText: string; clear?: boolean }
  | { type: "find_and_check"; name?: string; role?: string; text?: string; checked?: boolean }
  | { type: "click_at"; x: number; y: number }
  | { type: "what_at"; x: number; y: number }
  | { type: "regions" }
  | { type: "get_focus" }
  | { type: "modals" }
  | { type: "panels" }
  | { type: "semantic_resolve"; role: string; name: string }
  | { type: "os_click"; index?: number; ref?: string; x?: number; y?: number; button?: "left" | "right" }
  | { type: "os_key"; key: string; modifiers?: string[] }
  | { type: "os_type"; index?: number; ref?: string; text: string }
  | { type: "os_move"; path: Array<{ x: number; y: number }>; duration?: number }
  | { type: "screenshot_background"; format?: "png" | "jpeg"; quality?: number }
  | { type: "cdp_tree"; depth?: number }
  | { type: "passkey_check"; create?: boolean }
  | { type: "passkey_attach"; token: string; ms: number }
  | { type: "passkey_reply"; kind: "create" | "get"; requestId: number; reply: Record<string, unknown>; done?: boolean }
  | { type: "passkey_detach" }
  | { type: "capabilities" }

export interface HeaderRule {
  operation: "set" | "remove"
  header: string
  value?: string
}

export interface NetworkOverrideRule {
  id?: string
  urlPattern?: string
  methods?: string[]
  resourceTypes?: string[]
  replaceUrl?: string
  queryAddOrReplace?: Record<string, string | number | boolean>
  queryRemove?: string[]
  setHeaders?: Record<string, string>
  removeHeaders?: string[]
  postData?: string
}

export interface ActionResult {
  success: boolean
  error?: string
  data?: unknown
}

export interface PageState {
  url: string
  title: string
  elementTree: string
  staticText: string
  scrollPosition: { y: number; height: number; viewportHeight: number }
  tabId: number
  timestamp: number
}

export interface DaemonMessage {
  id: string
  action: Action
  tabId?: number
}

export interface DaemonResponse {
  id: string
  result: ActionResult
}
