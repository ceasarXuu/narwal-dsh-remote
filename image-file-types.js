/*
 * #15 D1: the one place that knows which raster images may be preserved on upload
 * and how their bytes prove the declared MIME. Sniffing is header-only: uploads
 * never trust the client's `mediaType` until `detectImageMediaType` agrees.
 */

const IMAGE_EXTENSIONS = new Map(Object.entries({
	'image/jpeg': ['jpg', 'jpeg'],
	'image/png': ['png'],
	'image/webp': ['webp'],
	'image/gif': ['gif'],
	'image/heic': ['heic'],
	'image/heif': ['heif'],
}))

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs'])
const HEIF_BRANDS = new Set(['heif', 'mif1', 'msf1'])
const AVIF_BRANDS = new Set(['avif', 'avis'])
const FILE_NAME_BYTES = 255

export const ORIGINAL_IMAGE_MEDIA_TYPES = new Set(IMAGE_EXTENSIONS.keys())

export function isImageMediaType(mediaType) {
	return typeof mediaType === 'string' && mediaType.startsWith('image/')
}

export function isOriginalImageMediaType(mediaType) {
	return ORIGINAL_IMAGE_MEDIA_TYPES.has(mediaType)
}

/** Canonical on-disk extension for a whitelisted image MIME. */
export function imageExtension(mediaType) {
	const extensions = IMAGE_EXTENSIONS.get(mediaType)
	return extensions ? extensions[0] : undefined
}

function isExtensionFor(mediaType, extension) {
	return IMAGE_EXTENSIONS.get(mediaType)?.includes(extension) ?? false
}

function lastSeparator(name) {
	return Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
}

function splitExtension(name) {
	const slash = lastSeparator(name)
	const dot = name.lastIndexOf('.')
	if (dot <= slash || dot === name.length - 1) return { stem: name, extension: '' }
	return { stem: name.slice(0, dot), extension: name.slice(dot) }
}

/** Truncate on code-point boundaries so a UTF-8 name never exceeds the budget. */
export function truncateUtf8(text, maxBytes) {
	if (maxBytes <= 0) return ''
	let used = 0
	let result = ''
	for (const character of text) {
		const bytes = Buffer.byteLength(character, 'utf8')
		if (used + bytes > maxBytes) break
		result += character
		used += bytes
	}
	return result
}

/** Truncate a filename to `maxBytes` UTF-8 bytes while retaining its suffix. */
export function truncateFileNameUtf8(name, maxBytes = FILE_NAME_BYTES) {
	if (typeof name !== 'string' || Buffer.byteLength(name, 'utf8') <= maxBytes) return name
	const { stem, extension } = splitExtension(name)
	const suffix = Buffer.byteLength(extension, 'utf8') <= maxBytes - 1 ? extension : ''
	const stemBudget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
	const trimmed = truncateUtf8(stem, stemBudget) || truncateUtf8('file', stemBudget)
	return `${trimmed}${suffix}`
}

/**
 * Correct a filename whose suffix disagrees with the detected bytes. A matching
 * suffix keeps the client's spelling, while every image name is truncated by
 * UTF-8 byte budget so the DSH 255-byte limit can never drop the suffix.
 */
export function normalizeImageFileName(name, mediaType) {
	const extension = imageExtension(mediaType)
	if (!extension) return truncateFileNameUtf8(name)
	const { stem, extension: currentExtension } = splitExtension(name)
	const current = currentExtension.slice(1).toLowerCase()
	const matches = Boolean(current) && isExtensionFor(mediaType, current)
	const suffix = matches ? currentExtension : `.${extension}`
	const base = matches ? name.slice(0, -currentExtension.length) : stem
	const budget = Math.max(0, FILE_NAME_BYTES - Buffer.byteLength(suffix, 'utf8'))
	const trimmed = truncateUtf8(base, budget) || truncateUtf8('image', budget)
	return `${trimmed}${suffix}`
}

function ascii(bytes, start, end) {
	return bytes.toString('latin1', start, end)
}

/** Parse the declared `ftyp` box without reading beyond its 32-bit length. */
function ftypBrands(bytes) {
	if (bytes.length < 16) return undefined
	const size = bytes.readUInt32BE(0)
	if (size < 16 || size > bytes.length || (size - 16) % 4 !== 0 || ascii(bytes, 4, 8) !== 'ftyp') return undefined
	const brands = [ascii(bytes, 8, 12)]
	for (let offset = 16; offset + 4 <= size; offset += 4) {
		brands.push(ascii(bytes, offset, offset + 4))
	}
	return brands
}

function heifMediaType(bytes) {
	const brands = ftypBrands(bytes)
	if (!brands) return undefined
	/* AVIF shares the mif1 compatible brand; it must never fall through to HEIF. */
	if (brands.some(brand => AVIF_BRANDS.has(brand))) return undefined
	if (brands.some(brand => HEIC_BRANDS.has(brand))) return 'image/heic'
	if (brands.some(brand => HEIF_BRANDS.has(brand))) return 'image/heif'
	return undefined
}

/** Identify a whitelisted raster image from its leading bytes. */
export function detectImageMediaType(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 12) return undefined
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
	if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
	const gif = ascii(bytes, 0, 6)
	if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'
	if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
	return heifMediaType(bytes)
}

/**
 * HEIC and HEIF are distinct accepted formats. A generic `mif1`-branded file is
 * HEIF, never a valid substitute for a HEIC declaration (and vice versa).
 */
export function mediaTypeMatchesImage(declared, detected) {
	if (!declared || !detected) return false
	return declared === detected
}

function pngSize(bytes) {
	if (bytes.length < 24 || ascii(bytes, 12, 16) !== 'IHDR') return undefined
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}

function gifSize(bytes) {
	if (bytes.length < 10) return undefined
	return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
}

function jpegSize(bytes) {
	let offset = 2
	while (offset + 9 < bytes.length) {
		if (bytes[offset] !== 0xff) return undefined
		const marker = bytes[offset + 1]
		if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
		if (marker === 0xd9 || marker === 0xda) return undefined
		const length = bytes.readUInt16BE(offset + 2)
		if (length < 2 || offset + 2 + length > bytes.length) return undefined
		const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
		if (isStartOfFrame) {
			return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
		}
		offset += 2 + length
	}
	return undefined
}

function webpSize(bytes) {
	if (bytes.length < 30) return undefined
	const chunk = ascii(bytes, 12, 16)
	if (chunk === 'VP8X') {
		const width = 1 + bytes.readUIntLE(24, 3)
		const height = 1 + bytes.readUIntLE(27, 3)
		return { width, height }
	}
	if (chunk === 'VP8 ') {
		if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
		return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
	}
	if (chunk === 'VP8L' && bytes[20] === 0x2f) {
		const bits = bytes.readUInt32LE(21)
		return {
			width: 1 + (bits & 0x3fff),
			height: 1 + ((bits >>> 14) & 0x3fff),
		}
	}
	return undefined
}

function heifSize(bytes) {
	/* `ispe` lives under meta/iprp/ipco; scanning is sufficient for a size cap. */
	let offset = bytes.indexOf('ispe', 0, 'latin1')
	while (offset >= 0 && offset + 16 <= bytes.length) {
		const width = bytes.readUInt32BE(offset + 8)
		const height = bytes.readUInt32BE(offset + 12)
		if (width > 0 && height > 0 && width <= 1_000_000 && height <= 1_000_000) return { width, height }
		offset = bytes.indexOf('ispe', offset + 4, 'latin1')
	}
	return undefined
}

/** Best-effort pixel dimensions without decoding; `undefined` means unknown. */
export function probeImageSize(bytes) {
	const mediaType = detectImageMediaType(bytes)
	if (mediaType === 'image/png') return pngSize(bytes)
	if (mediaType === 'image/gif') return gifSize(bytes)
	if (mediaType === 'image/jpeg') return jpegSize(bytes)
	if (mediaType === 'image/webp') return webpSize(bytes)
	if (mediaType === 'image/heic' || mediaType === 'image/heif') return heifSize(bytes)
	return undefined
}
