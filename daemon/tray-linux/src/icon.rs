use ksni::Icon;
use std::fs::File;
use std::io::BufReader;
#[cfg(test)]
use std::io::Cursor;

/// Decodes a PNG file into a `ksni::Icon` (ARGB32, network byte order / big-endian bytes [A, R, G, B]).
pub fn load_png_icon(path: &str) -> Option<Icon> {
    let file = File::open(path).ok()?;
    let decoder = png::Decoder::new(BufReader::new(file));
    decode_png_reader(decoder)
}

#[cfg(test)]
pub fn decode_png_bytes_to_argb(bytes: &[u8]) -> Option<Icon> {
    let decoder = png::Decoder::new(Cursor::new(bytes));
    decode_png_reader(decoder)
}

fn decode_png_reader<R: std::io::Read>(mut decoder: png::Decoder<R>) -> Option<Icon> {
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader.next_frame(&mut buf).ok()?;
    let pixels = &buf[..info.buffer_size()];
    let width = info.width;
    let height = info.height;
    if width == 0 || height == 0 {
        return None;
    }

    let argb = match info.color_type {
        png::ColorType::Rgba => rgba_to_argb(pixels),
        png::ColorType::Rgb => rgb_to_argb(pixels),
        png::ColorType::GrayscaleAlpha => ga_to_argb(pixels),
        png::ColorType::Grayscale => gray_to_argb(pixels),
        png::ColorType::Indexed => return None,
    };

    Some(Icon {
        width: width as i32,
        height: height as i32,
        data: argb,
    })
}

pub fn rgba_to_argb(rgba: &[u8]) -> Vec<u8> {
    let mut argb = Vec::with_capacity(rgba.len());
    for px in rgba.chunks_exact(4) {
        argb.push(px[3]); // A
        argb.push(px[0]); // R
        argb.push(px[1]); // G
        argb.push(px[2]); // B
    }
    argb
}

fn rgb_to_argb(rgb: &[u8]) -> Vec<u8> {
    let mut argb = Vec::with_capacity((rgb.len() / 3) * 4);
    for px in rgb.chunks_exact(3) {
        argb.push(255);
        argb.push(px[0]);
        argb.push(px[1]);
        argb.push(px[2]);
    }
    argb
}

fn ga_to_argb(ga: &[u8]) -> Vec<u8> {
    let mut argb = Vec::with_capacity(ga.len() * 2);
    for px in ga.chunks_exact(2) {
        argb.push(px[1]);
        argb.push(px[0]);
        argb.push(px[0]);
        argb.push(px[0]);
    }
    argb
}

fn gray_to_argb(gray: &[u8]) -> Vec<u8> {
    let mut argb = Vec::with_capacity(gray.len() * 4);
    for &g in gray {
        argb.push(255);
        argb.push(g);
        argb.push(g);
        argb.push(g);
    }
    argb
}

/// Returns the status dot RGBA color for a device connection mode.
pub fn status_dot_rgb(mode: Option<&str>) -> (u8, u8, u8) {
    match mode {
        Some("lan") => (0x34, 0xC7, 0x59),
        Some("relay") => (0x0A, 0x84, 0xFF),
        _ => (0x8E, 0x8E, 0x93),
    }
}

/// Encodes an anti-aliased 10x10 colored dot PNG for DBusMenu `icon-data`.
pub fn encode_dot_png(mode: Option<&str>) -> Vec<u8> {
    let (r, g, b) = status_dot_rgb(mode);
    const SIZE: usize = 10;
    let center = (SIZE as f32) / 2.0;
    let radius = 3.5_f32;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];

    for y in 0..SIZE {
        for x in 0..SIZE {
            let dx = (x as f32 + 0.5) - center;
            let dy = (y as f32 + 0.5) - center;
            let dist = (dx * dx + dy * dy).sqrt();
            let alpha = ((radius + 0.5 - dist).clamp(0.0, 1.0) * 255.0).round() as u8;
            let idx = (y * SIZE + x) * 4;
            rgba[idx] = r;
            rgba[idx + 1] = g;
            rgba[idx + 2] = b;
            rgba[idx + 3] = alpha;
        }
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, SIZE as u32, SIZE as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        if let Ok(mut writer) = encoder.write_header() {
            let _ = writer.write_image_data(&rgba);
        }
    }
    out
}

/// Generates a clean monochrome 32x32 ARGB32 fallback icon if `NARWAL_TRAY_ICON` is absent.
pub fn fallback_tray_icon() -> Icon {
    const SIZE: usize = 32;
    let mut data = vec![0u8; SIZE * SIZE * 4];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let fx = (x as f32 + 0.5) / (SIZE as f32) * 32.0;
            let fy = (y as f32 + 0.5) / (SIZE as f32) * 32.0;
            // Rounded outer badge silhouette with two eyes and subtle smile cutout.
            let dx = (fx - 16.0) / 11.5;
            let dy = (fy - 17.5) / 11.0;
            let outer = dx * dx + dy * dy <= 1.0;

            let horn_dx = (fx - 16.0) / 5.5;
            let horn_dy = (fy - 6.0) / 4.5;
            let crest = horn_dx * horn_dx + horn_dy * horn_dy <= 1.0;

            let ear_l = ((fx - 4.5) / 3.0).powi(2) + ((fy - 20.0) / 3.2).powi(2) <= 1.0;
            let ear_r = ((fx - 27.5) / 3.0).powi(2) + ((fy - 20.0) / 3.2).powi(2) <= 1.0;

            let eye_l = ((fx - 11.5) / 2.0).powi(2) + ((fy - 18.5) / 2.8).powi(2) <= 1.0;
            let eye_r = ((fx - 20.5) / 2.0).powi(2) + ((fy - 18.5) / 2.8).powi(2) <= 1.0;
            let mouth = ((fx - 16.0) / 2.2).powi(2) + ((fy - 23.8) / 1.2).powi(2) <= 1.0;

            if (outer || crest || ear_l || ear_r) && !eye_l && !eye_r && !mouth {
                let idx = (y * SIZE + x) * 4;
                data[idx] = 255; // A
                data[idx + 1] = 255; // R
                data[idx + 2] = 255; // G
                data[idx + 3] = 255; // B
            }
        }
    }
    Icon {
        width: SIZE as i32,
        height: SIZE as i32,
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_converts_to_argb_network_byte_order() {
        let rgba = [0x11, 0x22, 0x33, 0xFF, 0xAA, 0xBB, 0xCC, 0x80];
        let argb = rgba_to_argb(&rgba);
        assert_eq!(argb, vec![0xFF, 0x11, 0x22, 0x33, 0x80, 0xAA, 0xBB, 0xCC]);
    }

    #[test]
    fn encodes_and_decodes_colored_dot_pngs() {
        for (mode, expected_rgb) in [
            (Some("lan"), (0x34, 0xC7, 0x59)),
            (Some("relay"), (0x0A, 0x84, 0xFF)),
            (Some("offline"), (0x8E, 0x8E, 0x93)),
            (None, (0x8E, 0x8E, 0x93)),
        ] {
            let bytes = encode_dot_png(mode);
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
            let icon = decode_png_bytes_to_argb(&bytes).unwrap();
            assert_eq!(icon.width, 10);
            assert_eq!(icon.height, 10);
            assert_eq!(icon.data.len(), 10 * 10 * 4);
            // Center pixel at (5, 5) must be opaque with exact target color.
            let idx = (5 * 10 + 5) * 4;
            assert_eq!(icon.data[idx], 255);
            assert_eq!(
                (icon.data[idx + 1], icon.data[idx + 2], icon.data[idx + 3]),
                expected_rgb
            );
            // Corner pixel (0, 0) must be transparent.
            assert_eq!(icon.data[0], 0);
        }
    }

    #[test]
    fn fallback_icon_has_expected_dimensions_and_alpha() {
        let icon = fallback_tray_icon();
        assert_eq!(icon.width, 32);
        assert_eq!(icon.height, 32);
        assert_eq!(icon.data.len(), 32 * 32 * 4);
        let opaque_pixels = icon.data.chunks_exact(4).filter(|p| p[0] == 255).count();
        assert!(opaque_pixels > 100);
        assert!(opaque_pixels < 32 * 32);
    }
}
