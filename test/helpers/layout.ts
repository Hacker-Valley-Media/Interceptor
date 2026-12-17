// Happy DOM has no layout. Give just this fixture boxes so discovery runs unchanged.
export function makeRoot(html: string): HTMLElement {
  document.body.innerHTML = html
  document.body.querySelectorAll("*").forEach(el => {
    Object.defineProperty(el, "offsetParent", { value: document.body })
    el.getBoundingClientRect = () => el.hasAttribute("data-zero-area") ? new DOMRect() : new DOMRect(0, 0, 200, 46)
  })
  return document.body
}
