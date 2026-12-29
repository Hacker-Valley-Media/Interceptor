// Preloaded into a test's processes: an app of this Mac is never found, let alone started.
const which = Bun.which.bind(Bun)
Bun.which = (bin, options) => bin.startsWith("/Applications/") ? null : which(bin, options)
