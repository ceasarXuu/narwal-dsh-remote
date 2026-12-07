/*
 * #15 D1: macOS thumbnail backend. ImageIO is reached through JXA
 * (`osascript -l JavaScript`) so the desktop package keeps zero native
 * dependencies. Every conversion runs in the caller's private temp directory,
 * always uses frame 0 (GIF first frame), applies EXIF orientation, reads the
 * frame-0 pixel dimensions before decoding so the 64 MP budget is enforced by
 * ImageIO itself, caps the long edge without upscaling, and kills the child on
 * timeout or abort.
 */
import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const DEFAULT_MAX_PIXELS = 64 * 1024 * 1024

const SCRIPT = `
ObjC.import('Foundation')
ObjC.import('ImageIO')
ObjC.import('CoreGraphics')

function number(value) {
  if (value === null || value === undefined) return 0
  return Number(ObjC.unwrap(value))
}

function run(argv) {
  var input = argv[0]
  var output = argv[1]
  var maxEdge = Number(argv[2] || 640)
  var maxPixels = Number(argv[3] || ${DEFAULT_MAX_PIXELS})
  var sourceUrl = $.NSURL.fileURLWithPath(input)
  var source = $.CGImageSourceCreateWithURL(sourceUrl, $())
  if (!source) throw new Error('unreadable source')
  var properties = ObjC.unwrap(ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(source, 0, $())))
  if (!properties) throw new Error('invalid image dimensions')
  var pixelWidth = number(properties.PixelWidth)
  var pixelHeight = number(properties.PixelHeight)
  if (!isFinite(pixelWidth) || !isFinite(pixelHeight) ||
      pixelWidth < 1 || pixelHeight < 1 ||
      Math.floor(pixelWidth) !== pixelWidth || Math.floor(pixelHeight) !== pixelHeight) {
    throw new Error('invalid image dimensions')
  }
  if (maxPixels > 0 && pixelWidth * pixelHeight > maxPixels) throw new Error('pixels over limit')
  var options = $.NSMutableDictionary.dictionary
  options.setObjectForKey(true, 'kCGImageSourceCreateThumbnailFromImageAlways')
  options.setObjectForKey(true, 'kCGImageSourceCreateThumbnailWithTransform')
  options.setObjectForKey(true, 'kCGImageSourceShouldCacheImmediately')
  options.setObjectForKey(maxEdge, 'kCGImageSourceThumbnailMaxPixelSize')
  var image = $.CGImageSourceCreateThumbnailAtIndex(source, 0, options)
  if (!image) throw new Error('cannot create thumbnail')
  var alpha = number($.CGImageGetAlphaInfo(image))
  var png = alpha !== 0 && alpha !== 5 && alpha !== 6
  var type = png ? $.NSString.stringWithString('public.png')
    : $.NSString.stringWithString('public.jpeg')
  var destination = $.CGImageDestinationCreateWithURL($.NSURL.fileURLWithPath(output), type, 1, $())
  if (!destination) throw new Error('cannot create destination')
  var imageProperties = $.NSMutableDictionary.dictionary
  if (!png) imageProperties.setObjectForKey(0.7, 'kCGImageDestinationLossyCompressionQuality')
  $.CGImageDestinationAddImage(destination, image, imageProperties)
  if (!$.CGImageDestinationFinalize(destination)) throw new Error('cannot finalize image')
  return JSON.stringify({
    width: number($.CGImageGetWidth(image)),
    height: number($.CGImageGetHeight(image)),
    mimeType: png ? 'image/png' : 'image/jpeg',
  })
}
`

function engineError(reason, message) {
	return Object.assign(new Error(message), { code: `narwal/thumbnail-${reason}`, reason })
}

function classifyFailure(stderr) {
	if (/pixels over limit/i.test(stderr)) return 'input-too-large'
	if (/invalid image dimensions/i.test(stderr)) return 'corrupt'
	if (/unreadable source|cannot create thumbnail|cannot finalize image|cannot create destination/i.test(stderr)) return 'corrupt'
	return 'failed'
}

function executable(path) {
	try {
		accessSync(path, fsConstants.X_OK)
		return true
	} catch {
		return false
	}
}

function runProcess(command, args, timeoutMs, signal, spawnImpl) {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true })
			return
		}
		let child
		try {
			child = spawnImpl(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
		} catch (error) {
			resolve({ code: null, stdout: '', stderr: String(error?.message ?? error), timedOut: false, aborted: false })
			return
		}
		let stdout = ''
		let stderr = ''
		let timedOut = false
		let aborted = false
		const collect = (current, chunk) => current.length > 65_536 ? current : current + chunk.toString('utf8')
		child.stdout?.on('data', chunk => { stdout = collect(stdout, chunk) })
		child.stderr?.on('data', chunk => { stderr = collect(stderr, chunk) })
		const timer = setTimeout(() => {
			timedOut = true
			child.kill('SIGKILL')
		}, timeoutMs)
		const onAbort = () => {
			aborted = true
			child.kill('SIGKILL')
		}
		if (signal?.aborted) onAbort()
		else signal?.addEventListener('abort', onAbort, { once: true })
		const finish = (code) => {
			clearTimeout(timer)
			signal?.removeEventListener('abort', onAbort)
			resolve({ code, stdout, stderr, timedOut, aborted })
		}
		child.once('error', error => {
			stderr = stderr || String(error?.message ?? error)
			finish(null)
		})
		child.once('close', code => finish(code))
	})
}

/**
 * Non-macOS platforms and hosts without an executable ImageIO bridge get a
 * working object with `available: false`; the caller turns that into a
 * `downloadable: false` artifact response instead of an exception, and `hello`
 * must not advertise `imageVariants`.
 */
export function createMacThumbnailEngine({
	platform = process.platform,
	osascript = '/usr/bin/osascript',
	timeoutMs = 5000,
	spawnImpl = spawn,
} = {}) {
	if (platform !== 'darwin' || !executable(osascript)) {
		return {
			available: false,
			reason: 'unsupported',
			async transform() {
				throw engineError('unsupported', '当前平台没有缩略图后端。')
			},
		}
	}
	return {
		available: true,
		reason: undefined,
		async transform({ bytes, tempDirectory, maxEdge = 640, maxPixels = DEFAULT_MAX_PIXELS, signal, timeout = timeoutMs } = {}) {
			if (!Buffer.isBuffer(bytes) || !bytes.length || !tempDirectory) throw engineError('failed', '缩略图输入无效。')
			const scriptPath = join(tempDirectory, 'thumbnail.js')
			const inputPath = join(tempDirectory, 'source')
			const outputPath = join(tempDirectory, 'thumbnail.out')
			await writeFile(scriptPath, SCRIPT, { mode: 0o600 })
			await writeFile(inputPath, bytes, { mode: 0o600 })
			const result = await runProcess(
				osascript,
				['-l', 'JavaScript', scriptPath, inputPath, outputPath, String(maxEdge), String(maxPixels)],
				timeout,
				signal,
				spawnImpl,
			)
			if (result.timedOut) throw engineError('timeout', '缩略图生成超时。')
			if (result.aborted) throw engineError('aborted', '缩略图请求已取消。')
			if (result.code !== 0) throw engineError(classifyFailure(result.stderr), '缩略图生成失败。')
			let parsed
			try { parsed = JSON.parse(result.stdout.trim().split('\n').pop()) } catch { throw engineError('failed', '缩略图输出无效。') }
			if (!Number.isSafeInteger(parsed?.width) || !Number.isSafeInteger(parsed?.height) || parsed.width < 1 || parsed.height < 1 ||
				(parsed.mimeType !== 'image/png' && parsed.mimeType !== 'image/jpeg')) {
				throw engineError('failed', '缩略图输出无效。')
			}
			let output
			try { output = await readFile(outputPath) } catch { throw engineError('corrupt', '缩略图输出丢失。') }
			return { bytes: output, mimeType: parsed.mimeType, width: parsed.width, height: parsed.height }
		},
	}
}
