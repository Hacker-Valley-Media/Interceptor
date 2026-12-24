/**
 * cli/commands/data.ts — cookies, storage, history, bookmarks, downloads, clear, clipboard
 */

import { normalizeArgsSplit } from "../normalize"

type Action = { type: string; [key: string]: unknown }

export function parseDataCommand(args: string[], count?: number): Action {
  const { argv: filtered, positionalCount } = count === undefined ? normalizeArgsSplit(args) : { argv: args, positionalCount: count }
  const cmd = filtered[0]

  switch (cmd) {
    case "cookies":
      switch (filtered[1]) {
        case "set":
          return { type: "cookies_set", cookie: JSON.parse(filtered[2]) }
        case "delete":
          return { type: "cookies_delete", url: filtered[2], name: filtered[3] }
        default:
          return { type: "cookies_get", domain: filtered[1] }
      }

    case "storage": {
      const [verb, key, value] = filtered.slice(1, positionalCount + 1)
      const storageType = filtered.slice(positionalCount + 1).includes("--session") ? "session" : "local"
      if (verb === "set") {
        if (value === undefined) throw new Error("storage set requires <key> <value>")
        return { type: "storage_write", key, value, storageType }
      }
      if (verb === "delete") {
        if (key === undefined) throw new Error("storage delete requires <key>")
        return { type: "storage_delete", key, storageType }
      }
      return { type: "storage_read", key: verb, storageType }
    }

    case "history":
      if (filtered[1] === "delete") {
        return { type: "history_delete", url: filtered[2] }
      } else {
        return {
          type: "history_search",
          query: filtered[1] || "",
          maxResults: filtered[2] ? parseInt(filtered[2]) : 20
        }
      }

    case "bookmarks":
      if (filtered[1] === "add") {
        return { type: "bookmark_create", title: filtered[2], url: filtered[3] }
      } else if (filtered[1] === "delete") {
        return { type: "bookmark_delete", id: filtered[2] }
      } else if (filtered[1] === "tree") {
        return { type: "bookmark_tree" }
      } else {
        return { type: "bookmark_search", query: filtered[1] || "" }
      }

    case "downloads":
      if (filtered[1] === "start") {
        return { type: "downloads_start", url: filtered[2], filename: filtered[3] }
      } else if (filtered[1] === "cancel") {
        return { type: "downloads_cancel", downloadId: parseInt(filtered[2]) }
      } else {
        return { type: "downloads_search", query: filtered[1] }
      }

    case "clear": {
      const types = filtered.slice(1, positionalCount + 1)
      // Ignoring an apparent time bound after -- would clear all history of the selected types.
      if (types.some(type => type === "--since" || type.startsWith("--since="))) throw new Error("clear --since must precede --")
      let since: number | undefined
      for (let i = positionalCount + 1; i < filtered.length; i++) {
        if (filtered[i] !== "--since") continue
        const raw = filtered[++i]
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
          throw new Error("clear --since requires a non-negative integer timestamp in milliseconds")
        }
        since ??= Number(raw)
      }
      if (!types.length && since !== undefined) types.push("cache")
      return { type: "browsing_data_remove", types, since: since ?? 0 }
    }

    case "clipboard":
      if (filtered[1] === "write") {
        return { type: "clipboard_write", text: filtered.slice(2).join(" ") }
      } else {
        return { type: "clipboard_read" }
      }

    default:
      console.error(`error: unknown data command '${cmd}'`)
      process.exit(1)
  }
}
