use serde_json::{Map, Value, json};
use std::io::{self, BufRead, Write};
use std::thread;
use std::time::Duration;

#[cfg(windows)]
mod win32_backend;

const HANDS_VERSION: &str = "2.0.0";

#[derive(Debug, Clone)]
pub struct HandsError {
    pub code: &'static str,
    pub message: String,
}

impl HandsError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            code: "bad_request",
            message: message.into(),
        }
    }

    pub fn capture_failed(message: impl Into<String>) -> Self {
        Self {
            code: "capture_failed",
            message: message.into(),
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            code: "not_found",
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: "internal",
            message: message.into(),
        }
    }

    pub fn busy(message: impl Into<String>) -> Self {
        Self {
            code: "busy",
            message: message.into(),
        }
    }

    pub fn focus_moved(message: impl Into<String>) -> Self {
        Self {
            code: "focus_moved",
            message: message.into(),
        }
    }
}

pub fn permissions_json() -> Value {
    #[cfg(windows)]
    {
        win32_backend::probe_permissions()
    }
    #[cfg(not(windows))]
    {
        json!({
            "accessibility": false,
            "screenRecording": false,
            "inputMonitoring": false,
            "fullDiskAccess": false,
        })
    }
}

pub fn encode_png_rgba(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, HandsError> {
    let mut buf = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut buf, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| HandsError::capture_failed(format!("PNG header error: {e}")))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| HandsError::capture_failed(format!("PNG write error: {e}")))?;
    }
    Ok(buf)
}

/// Maps HALO key names to Windows Virtual-Key codes (VK_*).
pub fn map_key_name_to_vk(key: &str) -> Option<u16> {
    let lower = key.trim().to_ascii_lowercase();
    let vk = match lower.as_str() {
        "return" | "enter" => 0x0D,
        "tab" => 0x09,
        "space" | " " => 0x20,
        "backspace" | "delete_backward" => 0x08,
        "delete" | "forwarddelete" | "del" => 0x2E,
        "escape" | "esc" => 0x1B,
        "left" | "arrowleft" => 0x25,
        "up" | "arrowup" => 0x26,
        "right" | "arrowright" => 0x27,
        "down" | "arrowdown" => 0x28,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "page_up" => 0x21,
        "pagedown" | "page_down" => 0x22,
        "insert" => 0x2D,
        "capslock" => 0x14,
        "shift" => 0x10,
        "ctrl" | "control" => 0x11,
        "alt" | "option" => 0x12,
        "win" | "meta" | "super" | "command" | "cmd" => 0x5B,
        "f1" => 0x70,
        "f2" => 0x71,
        "f3" => 0x72,
        "f4" => 0x73,
        "f5" => 0x74,
        "f6" => 0x75,
        "f7" => 0x76,
        "f8" => 0x77,
        "f9" => 0x78,
        "f10" => 0x79,
        "f11" => 0x7A,
        "f12" => 0x7B,
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            if b.is_ascii_lowercase() {
                (b - b'a' + 0x41) as u16
            } else if b.is_ascii_digit() {
                b as u16
            } else {
                match b {
                    b'-' => 0xBD,
                    b'=' | b'+' => 0xBB,
                    b'[' => 0xDB,
                    b']' => 0xDD,
                    b'\\' => 0xDC,
                    b';' => 0xBA,
                    b'\'' => 0xDE,
                    b',' => 0xBC,
                    b'.' => 0xBE,
                    b'/' => 0xBF,
                    b'`' => 0xC0,
                    _ => return None,
                }
            }
        }
        _ => return None,
    };
    Some(vk)
}

/// Maps HALO modifier names to Windows Virtual-Key codes. Note `cmd`/`command` maps to Ctrl on Windows
/// for cross-platform shortcuts (unless `win`/`super` is explicitly requested).
pub fn map_modifier_to_vk(modifier: &str) -> Option<u16> {
    match modifier.trim().to_ascii_lowercase().as_str() {
        "ctrl" | "control" | "cmd" | "command" => Some(0x11),
        "alt" | "option" => Some(0x12),
        "shift" => Some(0x10),
        "win" | "super" | "meta" => Some(0x5B),
        _ => None,
    }
}

/// Parses a HALO key combo string (e.g. `"cmd+c"`, `"ctrl+shift+p"`, `"cmd++"`, `"alt+left"`, `"f5"`)
/// into `(modifier_vks, key_vk)` matching `native/halo-hands/Keys.swift` `parseCombo`.
pub fn parse_combo(combo: &str) -> Result<(Vec<u16>, u16), HandsError> {
    let trimmed = combo.trim();
    if trimmed.is_empty() {
        return Err(HandsError::bad_request("'combo' must not be empty"));
    }
    // Literal "+" key or trailing "++": e.g. "+" or "cmd++" -> key is "+"
    let (prefix, key_token) = if trimmed == "+" {
        ("", "+")
    } else if let Some(before) = trimmed.strip_suffix("++") {
        (before, "+")
    } else if let Some(idx) = trimmed.rfind('+') {
        (&trimmed[..idx], &trimmed[idx + 1..])
    } else {
        ("", trimmed)
    };

    let mut modifiers = Vec::new();
    if !prefix.is_empty() {
        for raw_mod in prefix.split('+') {
            let token = raw_mod.trim();
            if token.is_empty() {
                continue;
            }
            let vk = map_modifier_to_vk(token)
                .ok_or_else(|| HandsError::bad_request(format!("Unknown modifier '{token}' in combo '{combo}'")))?;
            if !modifiers.contains(&vk) {
                modifiers.push(vk);
            }
        }
    }

    let key_vk = map_key_name_to_vk(key_token)
        .ok_or_else(|| HandsError::bad_request(format!("Unknown key '{key_token}' in combo '{combo}'")))?;
    Ok((modifiers, key_vk))
}

fn dispatch(op: &str, params: &Map<String, Value>) -> Result<Value, HandsError> {
    match op {
        "hello" => Ok(json!({
            "version": HANDS_VERSION,
            "pid": std::process::id(),
            "permissions": permissions_json(),
        })),
        "permissions" => Ok(permissions_json()),
        "wait" => {
            let ms = params
                .get("ms")
                .and_then(|v| v.as_i64())
                .ok_or_else(|| HandsError::bad_request("'ms' is required"))?;
            if ms < 0 {
                return Err(HandsError::bad_request("'ms' must be >= 0"));
            }
            thread::sleep(Duration::from_millis(ms.min(10_000) as u64));
            Ok(json!({}))
        }
        "browser_js" | "browser_tabs" | "browser_navigate" | "browser_url" => Err(
            HandsError::not_found(
                "Browser Apple Events are macOS-only; use Windows UI Automation or visual grounding.",
            ),
        ),
        _ => dispatch_platform(op, params),
    }
}

#[cfg(windows)]
fn dispatch_platform(op: &str, params: &Map<String, Value>) -> Result<Value, HandsError> {
    win32_backend::dispatch(op, params)
}

#[cfg(not(windows))]
fn dispatch_platform(op: &str, _params: &Map<String, Value>) -> Result<Value, HandsError> {
    Err(HandsError::internal(format!(
        "alstead-halo-hands Windows helper cannot execute '{op}' on non-Windows host"
    )))
}

fn send_json(stdout: &mut io::BufWriter<io::StdoutLock<'_>>, value: &Value) {
    if let Ok(line) = serde_json::to_string(value) {
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    }
}

fn handle_line(line: &str, stdout: &mut io::BufWriter<io::StdoutLock<'_>>) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }

    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => {
            send_json(
                stdout,
                &json!({
                    "id": Value::Null,
                    "ok": false,
                    "error": { "code": "bad_request", "message": "request must be a JSON object" }
                }),
            );
            return;
        }
    };

    let Some(obj) = parsed.as_object() else {
        send_json(
            stdout,
            &json!({
                "id": Value::Null,
                "ok": false,
                "error": { "code": "bad_request", "message": "request must be a JSON object" }
            }),
        );
        return;
    };

    let id = obj.get("id").cloned().unwrap_or(Value::Null);
    let Some(op) = obj.get("op").and_then(|v| v.as_str()) else {
        send_json(
            stdout,
            &json!({
                "id": id,
                "ok": false,
                "error": { "code": "bad_request", "message": "'op' must be a string" }
            }),
        );
        return;
    };

    match dispatch(op, obj) {
        Ok(result) => send_json(stdout, &json!({ "id": id, "ok": true, "result": result })),
        Err(err) => send_json(
            stdout,
            &json!({
                "id": id,
                "ok": false,
                "error": { "code": err.code, "message": err.message }
            }),
        ),
    }
}

fn main() {
    #[cfg(windows)]
    win32_backend::init_process();

    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--permissions") {
        println!("{}", permissions_json());
        return;
    }

    let stdin = io::stdin();
    let stdout_handle = io::stdout();
    let mut stdout = io::BufWriter::new(stdout_handle.lock());

    for line_result in stdin.lock().lines() {
        match line_result {
            Ok(line) => handle_line(&line, &mut stdout),
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_and_permissions_match_halo_protocol() {
        let res = dispatch("hello", &Map::new()).expect("hello should succeed");
        assert_eq!(res["version"], HANDS_VERSION);
        assert!(res["permissions"]["accessibility"].is_boolean());
        assert!(res["permissions"]["screenRecording"].is_boolean());
        assert!(res["permissions"]["inputMonitoring"].is_boolean());
    }

    #[test]
    fn key_and_modifier_mapping_covers_common_shortcuts() {
        assert_eq!(map_key_name_to_vk("return"), Some(0x0D));
        assert_eq!(map_key_name_to_vk("escape"), Some(0x1B));
        assert_eq!(map_key_name_to_vk("a"), Some(0x41));
        assert_eq!(map_key_name_to_vk("f12"), Some(0x7B));
        assert_eq!(map_modifier_to_vk("cmd"), Some(0x11));
        assert_eq!(map_modifier_to_vk("ctrl"), Some(0x11));
        assert_eq!(map_modifier_to_vk("win"), Some(0x5B));
        assert_eq!(parse_combo("cmd+c").expect("cmd+c"), (vec![0x11], 0x43));
        assert_eq!(parse_combo("cmd++").expect("cmd++"), (vec![0x11], 0xBB));
        assert_eq!(parse_combo("alt+left").expect("alt+left"), (vec![0x12], 0x25));
        assert_eq!(parse_combo("f5").expect("f5"), (vec![], 0x74));
    }

    #[test]
    fn png_encoder_produces_valid_png_signature() {
        let rgba = vec![255u8; 4 * 2 * 2];
        let png_bytes = encode_png_rgba(2, 2, &rgba).expect("encode 2x2 png");
        assert_eq!(&png_bytes[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
    }
}
