use crate::quick_window::QuickWindowManager;
use crate::window_chrome::QUICK_COMPOSE_WINDOW_LABEL;
use serde::Serialize;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

const MAX_CAPTURE_WIDTH: u32 = 1280;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedScreenPayload {
    pub mime: &'static str,
    pub base64: String,
    pub width: u32,
    pub height: u32,
}

fn adler32(data: &[u8]) -> u32 {
    const MOD_ADLER: u32 = 65521;
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in data {
        a = (a + byte as u32) % MOD_ADLER;
        b = (b + a) % MOD_ADLER;
    }
    (b << 16) | a
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc_input = Vec::with_capacity(4 + data.len());
    crc_input.extend_from_slice(chunk_type);
    crc_input.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
}

/// Encodes an RGB24 buffer as a valid PNG using stored zlib blocks (zero extra crates).
pub fn encode_png_rgb(width: u32, height: u32, rgb: &[u8]) -> Result<Vec<u8>, String> {
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(3))
        .ok_or_else(|| "Screenshot dimensions overflow".to_string())?;
    if width == 0 || height == 0 || rgb.len() != expected {
        return Err("Invalid screenshot buffer".to_string());
    }

    let row_bytes = (width as usize) * 3;
    let raw_len = (row_bytes + 1)
        .checked_mul(height as usize)
        .ok_or_else(|| "Screenshot raw buffer overflow".to_string())?;
    let mut raw = Vec::with_capacity(raw_len);
    for y in 0..height as usize {
        raw.push(0); // filter type 0 (None)
        let start = y * row_bytes;
        raw.extend_from_slice(&rgb[start..start + row_bytes]);
    }

    // Wrap raw scanlines in zlib header + stored DEFLATE blocks + Adler-32.
    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78);
    zlib.push(0x01);
    const MAX_BLOCK: usize = 65535;
    let mut offset = 0;
    while offset < raw.len() {
        let remaining = raw.len() - offset;
        let len = remaining.min(MAX_BLOCK);
        let is_final = offset + len == raw.len();
        zlib.push(if is_final { 0x01 } else { 0x00 });
        let len_u16 = len as u16;
        zlib.extend_from_slice(&len_u16.to_le_bytes());
        zlib.extend_from_slice(&(!len_u16).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + len]);
        offset += len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: RGB
    write_png_chunk(&mut png, b"IHDR", &ihdr);
    write_png_chunk(&mut png, b"IDAT", &zlib);
    write_png_chunk(&mut png, b"IEND", &[]);
    Ok(png)
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}

pub fn downscale_bgra_to_rgb(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    max_w: u32,
) -> (u32, u32, Vec<u8>) {
    let dst_w = src_w.min(max_w).max(1);
    let dst_h = if src_w > dst_w {
        ((src_h as u64 * dst_w as u64) / src_w.max(1) as u64).max(1) as u32
    } else {
        src_h.max(1)
    };
    let mut rgb = Vec::with_capacity((dst_w as usize) * (dst_h as usize) * 3);
    for dy in 0..dst_h {
        let sy = ((dy as u64 * src_h as u64) / dst_h as u64).min(src_h.saturating_sub(1) as u64) as usize;
        for dx in 0..dst_w {
            let sx = ((dx as u64 * src_w as u64) / dst_w as u64).min(src_w.saturating_sub(1) as u64) as usize;
            let idx = (sy * src_w as usize + sx) * 4;
            if idx + 2 < bgra.len() {
                rgb.push(bgra[idx + 2]);
                rgb.push(bgra[idx + 1]);
                rgb.push(bgra[idx]);
            } else {
                rgb.extend_from_slice(&[0, 0, 0]);
            }
        }
    }
    (dst_w, dst_h, rgb)
}

#[cfg(target_os = "windows")]
fn capture_monitor_rect(x: i32, y: i32, w: i32, h: i32) -> Result<CapturedScreenPayload, String> {
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
        CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
        SRCCOPY, SelectObject,
    };

    if w <= 0 || h <= 0 {
        return Err("Invalid monitor dimensions".to_string());
    }

    // SAFETY: All Win32 GDI handles are checked for null and released before return.
    unsafe {
        let screen_dc = GetDC(std::ptr::null_mut());
        if screen_dc.is_null() {
            return Err("Could not acquire screen device context".to_string());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("Could not create compatible DC".to_string());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, w, h);
        if bitmap.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("Could not create capture bitmap".to_string());
        }
        let prev = SelectObject(mem_dc, bitmap);
        let blt_ok = BitBlt(mem_dc, 0, 0, w, h, screen_dc, x, y, SRCCOPY | CAPTUREBLT);
        if blt_ok == 0 {
            SelectObject(mem_dc, prev);
            DeleteObject(bitmap);
            DeleteDC(mem_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);
            return Err("Screen BitBlt capture failed".to_string());
        }

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down scanlines
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [std::mem::zeroed(); 1],
        };
        let buf_len = (w as usize)
            .checked_mul(h as usize)
            .and_then(|px| px.checked_mul(4))
            .ok_or_else(|| {
                SelectObject(mem_dc, prev);
                DeleteObject(bitmap);
                DeleteDC(mem_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                "Screen buffer size overflow".to_string()
            })?;
        let mut bgra = vec![0u8; buf_len];
        let lines = GetDIBits(
            mem_dc,
            bitmap,
            0,
            h as u32,
            bgra.as_mut_ptr() as *mut core::ffi::c_void,
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(mem_dc, prev);
        DeleteObject(bitmap);
        DeleteDC(mem_dc);
        ReleaseDC(std::ptr::null_mut(), screen_dc);

        if lines == 0 {
            return Err("Could not read screenshot pixels".to_string());
        }

        let (out_w, out_h, rgb) = downscale_bgra_to_rgb(&bgra, w as u32, h as u32, MAX_CAPTURE_WIDTH);
        let png = encode_png_rgb(out_w, out_h, &rgb)?;
        Ok(CapturedScreenPayload {
            mime: "image/png",
            base64: encode_base64(&png),
            width: out_w,
            height: out_h,
        })
    }
}

#[cfg(target_os = "windows")]
fn capture_for_window(app: &AppHandle) -> Result<CapturedScreenPayload, String> {
    let monitor = app
        .get_webview_window(QUICK_COMPOSE_WINDOW_LABEL)
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "No active monitor found".to_string())?;
    let pos = monitor.position();
    let size = monitor.size();
    capture_monitor_rect(pos.x, pos.y, size.width as i32, size.height as i32)
}

#[cfg(not(target_os = "windows"))]
fn capture_for_window(_app: &AppHandle) -> Result<CapturedScreenPayload, String> {
    Err("Native screen capture is currently supported on Windows desktop builds only.".to_string())
}

#[tauri::command]
pub fn capture_quick_window_screen(
    app: AppHandle,
    mgr: State<'_, QuickWindowManager>,
) -> Result<CapturedScreenPayload, String> {
    let window = app.get_webview_window(QUICK_COMPOSE_WINDOW_LABEL);
    let was_visible = window
        .as_ref()
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false);

    mgr.suppress_blur(700);
    if was_visible {
        if let Some(win) = window.as_ref() {
            let _ = win.hide();
        }
        thread::sleep(Duration::from_millis(140));
    }

    let result = capture_for_window(&app);

    if was_visible {
        mgr.suppress_blur(450);
        if let Some(win) = window.as_ref() {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encodes_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn png_encoder_produces_valid_signature_and_chunks() {
        let rgb = vec![255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
        let png = encode_png_rgb(2, 2, &rgb).expect("encode 2x2 png");
        assert_eq!(&png[0..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        assert!(png.windows(4).any(|w| w == b"IHDR"));
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert!(png.windows(4).any(|w| w == b"IEND"));
    }

    #[test]
    fn downscale_bgra_swaps_channels_and_caps_width() {
        let mut bgra = Vec::new();
        for _ in 0..(4 * 2) {
            bgra.extend_from_slice(&[10, 20, 30, 255]); // B, G, R, A
        }
        let (w, h, rgb) = downscale_bgra_to_rgb(&bgra, 4, 2, 2);
        assert_eq!((w, h), (2, 1));
        assert_eq!(rgb, vec![30, 20, 10, 30, 20, 10]);
    }
}
