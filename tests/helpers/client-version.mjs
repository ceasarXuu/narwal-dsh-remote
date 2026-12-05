import assert from 'node:assert/strict'

export function withClientVersion(source, version) {
  const binding = /const narwalClientVersion="[^"]*"(\/\*!@narwal-client-version\*\/;)/g
  assert.equal([...source.matchAll(binding)].length, 1)
  return source.replace(binding, (_line, marker) => `const narwalClientVersion=${JSON.stringify(version)}${marker}`)
}
