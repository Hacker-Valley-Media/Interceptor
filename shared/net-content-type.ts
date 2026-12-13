// The page and the file writer must agree on which responses are binary.
export function mediaType(contentType: string): string {
  return contentType.split(";", 1)[0].trim().toLowerCase()
}

export function isTextContentType(contentType: string): boolean {
  const type = mediaType(contentType)
  // Keep the JSON family readable for typed XHR, including vendor subtypes
  // and JSON Lines. A filename or other parameter cannot opt binary data in.
  if (type.startsWith("application/") && type.includes("json")) return true
  return /^(?:text\/|application\/(?:javascript|x-javascript|graphql|grpc-web-text(?:\+proto)?|x-www-form-urlencoded)$)|[\/+](?:json|xml)(?:$|\+)/.test(type)
}

export function isBinaryContentType(contentType: string): boolean {
  const type = mediaType(contentType)
  if (isTextContentType(type)) return false
  return /^(?:binary\/octet-stream$|(?:video|audio|image|font)\/|application\/(?:octet-stream|wasm|pdf|zip|gzip|x-protobuf|protobuf|grpc(?:-web)?(?:\+proto)?|vnd\.yt-ump|mp4|ogg|webm|x-woff|font-woff|x-font-woff|vnd\.ms-fontobject|x-tar|msgpack)$|model\/gltf-binary$)/.test(type)
}
