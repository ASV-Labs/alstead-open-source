use crate::{HandsError, encode_png_rgba, map_key_name_to_vk, map_modifier_to_vk, parse_combo};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use serde_json::{Map, Value, json};
use std::collections::VecDeque;
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
    CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, EnumDisplayMonitors, GetDC,
    GetDIBits, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_VALUE_TYPE, RegCloseKey,
    RegOpenKeyExW, RegQueryValueExW,
};
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentThreadId, GetProcessId, OpenProcess, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationValuePattern,
    UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId,
    UIA_DocumentControlTypeId, UIA_EditControlTypeId, UIA_HyperlinkControlTypeId,
    UIA_ListItemControlTypeId, UIA_MenuItemControlTypeId, UIA_RadioButtonControlTypeId,
    UIA_TabItemControlTypeId, UIA_TextControlTypeId, UIA_ValuePatternId, UIA_WindowControlTypeId,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, GetDpiForMonitor, MDT_EFFECTIVE_DPI,
    SetProcessDpiAwarenessContext,
};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetLastInputInfo, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, LASTINPUTINFO, MAPVK_VK_TO_VSC,
    MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, MapVirtualKeyW, SendInput, VIRTUAL_KEY,
};
use windows::Win32::UI::Shell::{
    SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetCursorPos, GetForegroundWindow, GetSystemMetrics, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
    SW_SHOWNOACTIVATE, SW_SHOWNORMAL, SetForegroundWindow, ShowWindow,
};
use windows::core::{PCWSTR, PWSTR};

const MAX_AX_NODES: usize = 350;
const MAX_AX_DEPTH: usize = 12;

pub fn init_process() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

/// Real runtime capability probe for Windows UI Automation, GDI capture, and input idle detection.
pub fn probe_permissions() -> Value {
    let accessibility = uia_instance().is_ok();
    let screen_recording = unsafe {
        let hdc = GetDC(HWND::default());
        if hdc.is_invalid() {
            false
        } else {
            ReleaseDC(HWND::default(), hdc);
            true
        }
    };
    let input_monitoring = unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        GetLastInputInfo(&mut info).as_bool()
    };
    json!({
        "accessibility": accessibility,
        "screenRecording": screen_recording,
        "inputMonitoring": input_monitoring,
        "fullDiskAccess": false,
    })
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

fn get_f64(params: &Map<String, Value>, key: &str) -> Option<f64> {
    params.get(key).and_then(|v| v.as_f64()).filter(|n| n.is_finite())
}

fn require_f64(params: &Map<String, Value>, key: &str) -> Result<f64, HandsError> {
    get_f64(params, key).ok_or_else(|| HandsError::bad_request(format!("'{key}' is required")))
}

fn get_i64(params: &Map<String, Value>, key: &str) -> Option<i64> {
    params.get(key).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|n| n.round() as i64)))
}

fn get_str<'a>(params: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    params.get(key).and_then(|v| v.as_str())
}

fn process_name_for_pid(pid: u32) -> String {
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return format!("pid-{pid}");
        };
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
        .is_ok();
        let _ = windows::Win32::Foundation::CloseHandle(handle);
        if !ok || len == 0 {
            return format!("pid-{pid}");
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        Path::new(&full)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&full)
            .to_string()
    }
}

fn window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }
}

fn user_idle_ms() -> u64 {
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut info).as_bool() {
            let now = GetTickCount64();
            let last = info.dwTime as u64;
            let now32 = now & 0xFFFF_FFFF;
            now32.wrapping_sub(last) & 0xFFFF_FFFF
        } else {
            0
        }
    }
}

fn check_input_guards(params: &Map<String, Value>) -> Result<(), HandsError> {
    if let Some(quiet_ms) = get_i64(params, "quietMs") {
        if quiet_ms > 0 {
            let idle = user_idle_ms();
            if idle < quiet_ms as u64 {
                return Err(HandsError::busy(format!(
                    "User input occurred {idle} ms ago (quiet window {quiet_ms} ms)."
                )));
            }
        }
    }
    if let Some(expect_front) = params.get("expectFront") {
        let fg_hwnd = unsafe { GetForegroundWindow() };
        let mut fg_pid: u32 = 0;
        if !fg_hwnd.0.is_null() {
            unsafe {
                GetWindowThreadProcessId(fg_hwnd, Some(&mut fg_pid));
            }
        }
        if let Some(obj) = expect_front.as_object() {
            if let Some(expected_pid) = obj.get("pid").and_then(|v| v.as_u64()) {
                if fg_pid as u64 != expected_pid {
                    let fg_app = process_name_for_pid(fg_pid);
                    return Err(HandsError::focus_moved(format!(
                        "Expected foreground pid {expected_pid}, found pid {fg_pid} ('{fg_app}')."
                    )));
                }
            } else if let Some(expected_app) = obj.get("app").and_then(|v| v.as_str()) {
                let fg_app = process_name_for_pid(fg_pid);
                if !fg_app.eq_ignore_ascii_case(expected_app) {
                    return Err(HandsError::focus_moved(format!(
                        "Expected frontmost app '{expected_app}', found '{fg_app}'."
                    )));
                }
            }
        } else if let Some(expected_app) = expect_front.as_str() {
            let fg_app = process_name_for_pid(fg_pid);
            if !fg_app.eq_ignore_ascii_case(expected_app) {
                return Err(HandsError::focus_moved(format!(
                    "Expected frontmost app '{expected_app}', found '{fg_app}'."
                )));
            }
        }
    }
    Ok(())
}

#[derive(Clone)]
struct MonitorRecord {
    id: usize,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    scale: f64,
    main: bool,
}

fn list_monitors() -> Vec<MonitorRecord> {
    unsafe extern "system" fn enum_proc(
        hmonitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let monitors = unsafe { &mut *(lparam.0 as *mut Vec<MonitorRecord>) };
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if unsafe { GetMonitorInfoW(hmonitor, &mut info.monitorInfo) }.as_bool() {
            let r = info.monitorInfo.rcMonitor;
            let mut dpi_x: u32 = 96;
            let mut dpi_y: u32 = 96;
            let scale = if unsafe { GetDpiForMonitor(hmonitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y) }.is_ok() {
                (dpi_x as f64 / 96.0).max(1.0)
            } else {
                1.0
            };
            let id = monitors.len() + 1;
            monitors.push(MonitorRecord {
                id,
                x: r.left,
                y: r.top,
                w: (r.right - r.left).max(1),
                h: (r.bottom - r.top).max(1),
                scale,
                main: (info.monitorInfo.dwFlags & 1) != 0,
            });
        }
        BOOL(1)
    }

    let mut monitors: Vec<MonitorRecord> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_proc),
            LPARAM((&mut monitors as *mut Vec<MonitorRecord>) as isize),
        );
    }
    monitors
}

fn op_displays() -> Result<Value, HandsError> {
    let monitors = list_monitors();
    let list: Vec<Value> = monitors
        .into_iter()
        .map(|m| {
            json!({
                "id": m.id,
                "x": m.x,
                "y": m.y,
                "w": m.w,
                "h": m.h,
                "scale": m.scale,
                "main": m.main,
            })
        })
        .collect();
    Ok(json!({ "displays": list }))
}

fn capture_rect_png(x: i32, y: i32, w: i32, h: i32) -> Result<(Vec<u8>, u32, u32), HandsError> {
    let width = w.max(1) as u32;
    let height = h.max(1) as u32;
    unsafe {
        let screen_dc = GetDC(HWND::default());
        if screen_dc.is_invalid() {
            return Err(HandsError::capture_failed("GetDC returned null screen DC."));
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            ReleaseDC(HWND::default(), screen_dc);
            return Err(HandsError::capture_failed("CreateCompatibleDC failed."));
        }
        let bmp = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        if bmp.is_invalid() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            return Err(HandsError::capture_failed("CreateCompatibleBitmap failed."));
        }
        let old = SelectObject(mem_dc, bmp);
        let blt_ok = BitBlt(mem_dc, 0, 0, width as i32, height as i32, screen_dc, x, y, SRCCOPY | CAPTUREBLT).is_ok();
        if !blt_ok {
            SelectObject(mem_dc, old);
            let _ = DeleteObject(bmp);
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
            return Err(HandsError::capture_failed("BitBlt screen capture failed."));
        }

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bgra = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(
            mem_dc,
            bmp,
            0,
            height,
            Some(bgra.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp);
        let _ = DeleteDC(mem_dc);
        ReleaseDC(HWND::default(), screen_dc);

        if lines == 0 {
            return Err(HandsError::capture_failed("GetDIBits returned 0 scanlines."));
        }

        for px in bgra.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        let png_bytes = encode_png_rgba(width, height, &bgra)?;
        Ok((png_bytes, width, height))
    }
}

fn op_screenshot(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let monitors = list_monitors();
    let display_id = get_i64(params, "displayId").map(|v| v as usize);
    let monitor = display_id
        .and_then(|id| monitors.iter().find(|m| m.id == id))
        .or_else(|| monitors.iter().find(|m| m.main))
        .or_else(|| monitors.first())
        .cloned()
        .ok_or_else(|| HandsError::capture_failed("No displays available."))?;

    let (rx, ry, rw, rh) = match (
        get_f64(params, "x"),
        get_f64(params, "y"),
        get_f64(params, "w"),
        get_f64(params, "h"),
    ) {
        (Some(x), Some(y), Some(w), Some(h)) => (x.round() as i32, y.round() as i32, w.round() as i32, h.round() as i32),
        _ => (monitor.x, monitor.y, monitor.w, monitor.h),
    };

    let (png_bytes, width, height) = capture_rect_png(rx, ry, rw, rh)?;
    Ok(json!({
        "displayId": monitor.id,
        "pngBase64": BASE64.encode(png_bytes),
        "width": width,
        "height": height,
        "points": { "x": rx, "y": ry, "w": rw, "h": rh },
        "scale": monitor.scale,
    }))
}

fn op_zoom(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let cx = require_f64(params, "x")?.round() as i32;
    let cy = require_f64(params, "y")?.round() as i32;
    let w = get_f64(params, "w").unwrap_or(320.0).round() as i32;
    let h = get_f64(params, "h").unwrap_or(240.0).round() as i32;
    let rx = cx - w / 2;
    let ry = cy - h / 2;
    let (png_bytes, width, height) = capture_rect_png(rx, ry, w, h)?;
    Ok(json!({
        "displayId": 1,
        "pngBase64": BASE64.encode(png_bytes),
        "width": width,
        "height": height,
        "points": { "x": rx, "y": ry, "w": w, "h": h },
        "scale": 1.0,
    }))
}

fn op_cursor() -> Result<Value, HandsError> {
    let mut pt = POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut pt);
    }
    Ok(json!({ "x": pt.x, "y": pt.y }))
}

fn normalize_virtual_coords(x: f64, y: f64) -> (i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN) as f64;
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN) as f64;
        let vw = (GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1).max(1) as f64;
        let vh = (GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1).max(1) as f64;
        let nx = (((x - vx) * 65535.0) / vw).round().clamp(0.0, 65535.0) as i32;
        let ny = (((y - vy) * 65535.0) / vh).round().clamp(0.0, 65535.0) as i32;
        (nx, ny)
    }
}

fn send_inputs_checked(inputs: &[INPUT], kind: &str) -> Result<(), HandsError> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) } as usize;
    if sent != inputs.len() {
        let win_err = unsafe { windows::Win32::Foundation::GetLastError().0 };
        return Err(HandsError {
            code: "permission_denied",
            message: format!(
                "Windows SendInput rejected {kind} ({sent}/{} events delivered, Win32 error {win_err} — target window may be elevated or UIPI-protected)",
                inputs.len()
            ),
        });
    }
    Ok(())
}

fn send_mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, mouse_data: u32) -> Result<(), HandsError> {
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_inputs_checked(&[input], "mouse input")
}

fn move_mouse_to(x: f64, y: f64) -> Result<(), HandsError> {
    let (nx, ny) = normalize_virtual_coords(x, y);
    send_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0)
}

fn button_flags(button: &str) -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    match button.to_ascii_lowercase().as_str() {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    }
}

fn is_extended_vk(vk: u16) -> bool {
    matches!(
        vk,
        0x21..=0x28 // PgUp, PgDn, End, Home, Left, Up, Right, Down
        | 0x2D // Insert
        | 0x2E // Delete
        | 0x5B..=0x5D // LWin, RWin, Apps
    )
}

fn send_vk(vk: u16, up: bool) -> Result<(), HandsError> {
    let mut flags = if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) };
    if is_extended_vk(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) as u16 };
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_inputs_checked(&[input], "keyboard input")
}

fn parse_modifiers_array(params: &Map<String, Value>) -> Vec<u16> {
    let mut mods = Vec::new();
    if let Some(arr) = params.get("modifiers").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(vk) = item.as_str().and_then(map_modifier_to_vk) {
                if !mods.contains(&vk) {
                    mods.push(vk);
                }
            }
        }
    }
    mods
}

fn with_modifiers<T, F>(modifiers: &[u16], action: F) -> Result<T, HandsError>
where
    F: FnOnce() -> Result<T, HandsError>,
{
    let mut pressed = Vec::with_capacity(modifiers.len());
    for &m in modifiers {
        if let Err(err) = send_vk(m, false) {
            for &pm in pressed.iter().rev() {
                let _ = send_vk(pm, true);
            }
            return Err(err);
        }
        pressed.push(m);
    }
    let result = action();
    for &pm in pressed.iter().rev() {
        let _ = send_vk(pm, true);
    }
    result
}

fn send_unicode_unit(unit: u16) -> Result<(), HandsError> {
    let down = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: KEYEVENTF_UNICODE,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    let up = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(0),
                wScan: unit,
                dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    send_inputs_checked(&[down, up], "unicode text input")
}

fn op_move(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let x = require_f64(params, "x")?;
    let y = require_f64(params, "y")?;
    move_mouse_to(x, y)?;
    Ok(json!({ "x": x, "y": y }))
}

fn op_click(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let x = require_f64(params, "x")?;
    let y = require_f64(params, "y")?;
    let button = get_str(params, "button").unwrap_or("left");
    let count = get_i64(params, "count").unwrap_or(1).clamp(1, 3);
    let modifiers = parse_modifiers_array(params);
    let (down, up) = button_flags(button);
    move_mouse_to(x, y)?;
    thread::sleep(Duration::from_millis(12));
    with_modifiers(&modifiers, || {
        for i in 0..count {
            send_mouse(down, 0, 0, 0)?;
            thread::sleep(Duration::from_millis(15));
            send_mouse(up, 0, 0, 0)?;
            if i + 1 < count {
                thread::sleep(Duration::from_millis(45));
            }
        }
        Ok(())
    })?;
    Ok(json!({ "x": x, "y": y, "button": button, "count": count }))
}

fn op_mouse_down(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    if let (Some(x), Some(y)) = (get_f64(params, "x"), get_f64(params, "y")) {
        move_mouse_to(x, y)?;
    }
    let button = get_str(params, "button").unwrap_or("left");
    let (down, _) = button_flags(button);
    send_mouse(down, 0, 0, 0)?;
    Ok(json!({ "button": button }))
}

fn op_mouse_up(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    if let (Some(x), Some(y)) = (get_f64(params, "x"), get_f64(params, "y")) {
        move_mouse_to(x, y)?;
    }
    let button = get_str(params, "button").unwrap_or("left");
    let (_, up) = button_flags(button);
    send_mouse(up, 0, 0, 0)?;
    Ok(json!({ "button": button }))
}

fn op_drag(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let from = params.get("from").and_then(|v| v.as_object()).ok_or_else(|| HandsError::bad_request("'from' is required"))?;
    let to = params.get("to").and_then(|v| v.as_object()).ok_or_else(|| HandsError::bad_request("'to' is required"))?;
    let fx = require_f64(from, "x")?;
    let fy = require_f64(from, "y")?;
    let tx = require_f64(to, "x")?;
    let ty = require_f64(to, "y")?;
    let button = get_str(params, "button").unwrap_or("left");
    let duration_ms = get_i64(params, "durationMs").unwrap_or(240).clamp(60, 5_000) as u64;
    let modifiers = parse_modifiers_array(params);
    let (down, up) = button_flags(button);
    let steps = ((duration_ms / 16).clamp(6, 60)) as usize;
    let step_delay = Duration::from_millis((duration_ms / steps as u64).max(4));
    move_mouse_to(fx, fy)?;
    thread::sleep(Duration::from_millis(20));
    with_modifiers(&modifiers, || {
        send_mouse(down, 0, 0, 0)?;
        for s in 1..=steps {
            let t = s as f64 / steps as f64;
            if let Err(err) = move_mouse_to(fx + (tx - fx) * t, fy + (ty - fy) * t) {
                let _ = send_mouse(up, 0, 0, 0);
                return Err(err);
            }
            thread::sleep(step_delay);
        }
        send_mouse(up, 0, 0, 0)?;
        Ok(())
    })?;
    Ok(json!({ "from": { "x": fx, "y": fy }, "to": { "x": tx, "y": ty } }))
}

fn op_scroll(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    if let (Some(x), Some(y)) = (get_f64(params, "x"), get_f64(params, "y")) {
        move_mouse_to(x, y)?;
    }
    let dx = get_f64(params, "dx").unwrap_or(0.0);
    let dy = get_f64(params, "dy").unwrap_or(0.0);
    let modifiers = parse_modifiers_array(params);
    // HaloService sends pixel deltas (amount * 60px per notch); Win32 WHEEL_DELTA is 120 per notch (120 / 60 = 2.0).
    with_modifiers(&modifiers, || {
        if dy != 0.0 {
            let delta = (dy * 2.0).round() as i32;
            if delta != 0 {
                send_mouse(MOUSEEVENTF_WHEEL, 0, 0, delta as u32)?;
            }
        }
        if dx != 0.0 {
            let delta = (dx * 2.0).round() as i32;
            if delta != 0 {
                send_mouse(MOUSEEVENTF_HWHEEL, 0, 0, delta as u32)?;
            }
        }
        Ok(())
    })?;
    Ok(json!({ "dx": dx, "dy": dy }))
}

fn op_type(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let text = get_str(params, "text").ok_or_else(|| HandsError::bad_request("'text' is required"))?;
    let mut events = 0usize;
    for ch in text.chars() {
        if ch == '\n' {
            send_vk(0x0D, false)?;
            send_vk(0x0D, true)?;
            events += 2;
        } else if ch == '\t' {
            send_vk(0x09, false)?;
            send_vk(0x09, true)?;
            events += 2;
        } else {
            let mut buf = [0u16; 2];
            for unit in ch.encode_utf16(&mut buf) {
                send_unicode_unit(*unit)?;
                events += 2;
            }
        }
    }
    let chars = text.chars().count();
    Ok(json!({
        "characters": chars,
        "total": chars,
        "events": events,
        "via": "keystrokes",
        "attempts": 1,
        "verified": false,
    }))
}

fn op_key(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let repeat = get_i64(params, "repeat").unwrap_or(1).clamp(1, 100);
    let (modifiers, vk, label) = if let Some(combo) = get_str(params, "combo") {
        let (mods, key_vk) = parse_combo(combo)?;
        (mods, key_vk, combo.to_string())
    } else {
        let key = get_str(params, "key")
            .ok_or_else(|| HandsError::bad_request("'combo' or 'key' is required"))?;
        let key_vk = map_key_name_to_vk(key)
            .ok_or_else(|| HandsError::bad_request(format!("Unknown key '{key}'")))?;
        (parse_modifiers_array(params), key_vk, key.to_string())
    };

    for i in 0..repeat {
        with_modifiers(&modifiers, || {
            send_vk(vk, false)?;
            thread::sleep(Duration::from_millis(12));
            send_vk(vk, true)
        })?;
        if i + 1 < repeat {
            thread::sleep(Duration::from_millis(20));
        }
    }
    Ok(json!({ "combo": label, "repeat": repeat }))
}

fn op_hold_key(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let (modifiers, vk, label) = if let Some(combo) = get_str(params, "combo") {
        let (mods, key_vk) = parse_combo(combo)?;
        (mods, key_vk, combo.to_string())
    } else {
        let key = get_str(params, "key")
            .ok_or_else(|| HandsError::bad_request("'combo' or 'key' is required"))?;
        let key_vk = map_key_name_to_vk(key)
            .ok_or_else(|| HandsError::bad_request(format!("Unknown key '{key}'")))?;
        (parse_modifiers_array(params), key_vk, key.to_string())
    };
    let ms = get_i64(params, "durationMs")
        .or_else(|| get_i64(params, "ms"))
        .unwrap_or(200)
        .clamp(10, 5_000) as u64;
    with_modifiers(&modifiers, || {
        send_vk(vk, false)?;
        thread::sleep(Duration::from_millis(ms));
        send_vk(vk, true)
    })?;
    Ok(json!({ "combo": label, "durationMs": ms }))
}

fn op_frontmost() -> Result<Value, HandsError> {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return Ok(json!({ "app": "", "pid": 0, "window": Value::Null }));
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let app = process_name_for_pid(pid);
        let title = window_title(hwnd);
        let mut rect = RECT::default();
        let _ = GetWindowRect(hwnd, &mut rect);
        Ok(json!({
            "app": app,
            "pid": pid,
            "window": {
                "title": title,
                "x": rect.left,
                "y": rect.top,
                "w": (rect.right - rect.left).max(0),
                "h": (rect.bottom - rect.top).max(0),
                "windowId": hwnd.0 as usize,
            }
        }))
    }
}

fn op_windows(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let filter_app = get_str(params, "app").map(|s| s.to_ascii_lowercase());
    struct State {
        rows: Vec<Value>,
        filter_app: Option<String>,
    }
    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut State) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let title = window_title(hwnd);
        if title.trim().is_empty() {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        let app = process_name_for_pid(pid);
        if let Some(ref wanted) = state.filter_app {
            if !app.to_ascii_lowercase().contains(wanted) {
                return BOOL(1);
            }
        }
        let mut rect = RECT::default();
        let _ = unsafe { GetWindowRect(hwnd, &mut rect) };
        let w = (rect.right - rect.left).max(0);
        let h = (rect.bottom - rect.top).max(0);
        if w == 0 || h == 0 {
            return BOOL(1);
        }
        state.rows.push(json!({
            "windowId": hwnd.0 as usize,
            "pid": pid,
            "app": app,
            "title": title,
            "x": rect.left,
            "y": rect.top,
            "w": w,
            "h": h,
            "layer": 0,
        }));
        BOOL(1)
    }

    let mut state = State {
        rows: Vec::new(),
        filter_app,
    };
    unsafe {
        let _ = EnumWindows(Some(enum_proc), LPARAM((&mut state as *mut State) as isize));
    }
    Ok(json!({ "windows": state.rows }))
}

fn read_registry_app_path(root: HKEY, exe_name: &str) -> Option<PathBuf> {
    let subkey = to_wide_null(&format!(
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\{exe_name}"
    ));
    let mut hkey = HKEY::default();
    let status = unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut hkey) };
    if status.is_err() {
        return None;
    }
    let mut buf = [0u16; 1024];
    let mut buf_bytes = (buf.len() * std::mem::size_of::<u16>()) as u32;
    let mut reg_type = REG_VALUE_TYPE(0);
    let q_status = unsafe {
        RegQueryValueExW(
            hkey,
            PCWSTR::null(),
            None,
            Some(&mut reg_type),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut buf_bytes),
        )
    };
    unsafe {
        let _ = RegCloseKey(hkey);
    }
    if q_status.is_err() || buf_bytes < 2 {
        return None;
    }
    let len = (buf_bytes as usize / 2).min(buf.len());
    let raw = String::from_utf16_lossy(&buf[..len])
        .trim_end_matches('\0')
        .trim()
        .trim_matches('"')
        .to_string();
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    if path.is_file() { Some(path) } else { None }
}

fn find_start_menu_shortcut(dir: &Path, stem_lower: &str, depth: usize) -> Option<PathBuf> {
    if depth > 4 {
        return None;
    }
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_start_menu_shortcut(&path, stem_lower, depth + 1) {
                return Some(found);
            }
        } else if path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lnk"))
        {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if stem.to_ascii_lowercase() == stem_lower {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn resolve_installed_windows_app(raw_name: &str) -> Result<PathBuf, HandsError> {
    let trimmed = raw_name.trim();
    if trimmed.is_empty()
        || trimmed.contains("://")
        || trimmed.contains(':')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('"')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(HandsError::bad_request(format!(
            "Refusing unsafe application identifier '{trimmed}'. Provide an installed application name."
        )));
    }

    let lower = trimmed.to_ascii_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    let exe_name = format!("{stem}.exe");

    // 1. Registered Windows App Paths (HKCU then HKLM)
    if let Some(path) = read_registry_app_path(HKEY_CURRENT_USER, &exe_name)
        .or_else(|| read_registry_app_path(HKEY_LOCAL_MACHINE, &exe_name))
    {
        return Ok(path);
    }

    // 2. Start Menu shortcuts (exact stem match)
    for env_var in ["ProgramData", "APPDATA"] {
        if let Ok(base) = std::env::var(env_var) {
            let programs = PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            if let Some(shortcut) = find_start_menu_shortcut(&programs, stem, 0) {
                return Ok(shortcut);
            }
        }
    }

    // 3. Built-in Windows system apps
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let builtin_allowed = [
        "notepad",
        "calc",
        "mspaint",
        "explorer",
        "cmd",
        "powershell",
        "snippingtool",
    ];
    if builtin_allowed.contains(&stem) {
        for sub in ["System32", ""] {
            let candidate = if sub.is_empty() {
                PathBuf::from(&system_root).join(&exe_name)
            } else {
                PathBuf::from(&system_root).join(sub).join(&exe_name)
            };
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(HandsError::not_found(format!(
        "Installed Windows application '{trimmed}' was not found."
    )))
}

fn op_open_app(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let activate = params.get("activate").and_then(|v| v.as_bool()).unwrap_or(true);
    if activate {
        check_input_guards(params)?;
    }
    let app = get_str(params, "app")
        .or_else(|| get_str(params, "name"))
        .ok_or_else(|| HandsError::bad_request("'app' is required"))?;
    let resolved = resolve_installed_windows_app(app)?;
    let verb = to_wide_null("open");
    let target = to_wide_null(&resolved.to_string_lossy());
    let mut sei = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        hwnd: HWND::default(),
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(target.as_ptr()),
        lpParameters: PCWSTR::null(),
        lpDirectory: PCWSTR::null(),
        nShow: if activate { SW_SHOWNORMAL.0 } else { SW_SHOWNOACTIVATE.0 },
        ..Default::default()
    };
    let launched_pid: u32 = unsafe {
        if ShellExecuteExW(&mut sei).is_err() {
            return Err(HandsError::not_found(format!("Could not launch application '{app}'.")));
        }
        let pid = if !sei.hProcess.is_invalid() {
            let p = GetProcessId(sei.hProcess);
            let _ = CloseHandle(sei.hProcess);
            p
        } else {
            0
        };
        pid
    };
    Ok(json!({ "app": app, "pid": launched_pid, "opened": true }))
}

fn op_focus_app(params: &Map<String, Value>) -> Result<Value, HandsError> {
    check_input_guards(params)?;
    let wanted_app = get_str(params, "app")
        .or_else(|| get_str(params, "name"))
        .map(|s| s.trim().to_ascii_lowercase());
    let wanted_pid = get_i64(params, "pid").map(|v| v as u32);
    if wanted_app.is_none() && wanted_pid.is_none() {
        return Err(HandsError::bad_request("'app' or 'pid' is required"));
    }

    struct Target {
        wanted_stem: Option<String>,
        wanted_pid: Option<u32>,
        found: Option<(HWND, u32)>,
    }
    unsafe extern "system" fn find_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut Target) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let mut pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        if let Some(wp) = state.wanted_pid {
            if pid == wp {
                state.found = Some((hwnd, pid));
                return BOOL(0);
            }
        }
        if let Some(ref ws) = state.wanted_stem {
            let app = process_name_for_pid(pid).to_ascii_lowercase();
            let app_stem = app.strip_suffix(".exe").unwrap_or(&app);
            if app_stem == ws {
                state.found = Some((hwnd, pid));
                return BOOL(0);
            }
        }
        BOOL(1)
    }

    let wanted_stem = wanted_app.map(|s| s.strip_suffix(".exe").unwrap_or(&s).to_string());
    let mut target = Target {
        wanted_stem,
        wanted_pid,
        found: None,
    };
    unsafe {
        let _ = EnumWindows(Some(find_proc), LPARAM((&mut target as *mut Target) as isize));
    }
    let Some((hwnd, target_pid)) = target.found else {
        return Err(HandsError::not_found("Matching window was not found to focus."));
    };
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let cur_tid = GetCurrentThreadId();
        let attached = fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        if attached {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
    }
    thread::sleep(Duration::from_millis(30));
    let actual_fg = unsafe { GetForegroundWindow() };
    if actual_fg != hwnd {
        let mut actual_pid: u32 = 0;
        if !actual_fg.0.is_null() {
            unsafe {
                GetWindowThreadProcessId(actual_fg, Some(&mut actual_pid));
            }
        }
        if actual_pid != target_pid {
            return Err(HandsError::not_found(
                "Windows did not allow bringing the target window to the foreground.",
            ));
        }
    }
    let mut front = op_frontmost()?;
    if let Some(obj) = front.as_object_mut() {
        obj.insert("activated".to_string(), Value::Bool(true));
    }
    Ok(front)
}

fn uia_instance() -> Result<IUIAutomation, HandsError> {
    unsafe {
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| HandsError::internal(format!("Windows UI Automation init failed: {e}")))
    }
}

fn control_type_to_role(id: i32) -> &'static str {
    if id == UIA_ButtonControlTypeId.0 {
        "AXButton"
    } else if id == UIA_EditControlTypeId.0 {
        "AXTextField"
    } else if id == UIA_DocumentControlTypeId.0 {
        "AXTextArea"
    } else if id == UIA_TextControlTypeId.0 {
        "AXStaticText"
    } else if id == UIA_CheckBoxControlTypeId.0 {
        "AXCheckBox"
    } else if id == UIA_RadioButtonControlTypeId.0 {
        "AXRadioButton"
    } else if id == UIA_ComboBoxControlTypeId.0 {
        "AXPopUpButton"
    } else if id == UIA_HyperlinkControlTypeId.0 {
        "AXLink"
    } else if id == UIA_MenuItemControlTypeId.0 {
        "AXMenuItem"
    } else if id == UIA_TabItemControlTypeId.0 {
        "AXTab"
    } else if id == UIA_ListItemControlTypeId.0 {
        "AXRow"
    } else if id == UIA_WindowControlTypeId.0 {
        "AXWindow"
    } else {
        "AXGroup"
    }
}

fn is_pressable_role(role: &str) -> bool {
    matches!(
        role,
        "AXButton"
            | "AXLink"
            | "AXCheckBox"
            | "AXRadioButton"
            | "AXPopUpButton"
            | "AXMenuItem"
            | "AXTab"
            | "AXTextField"
            | "AXTextArea"
            | "AXRow"
    )
}

fn read_element_value(el: &IUIAutomationElement) -> Option<String> {
    unsafe {
        let pattern: IUIAutomationValuePattern = el.GetCurrentPatternAs(UIA_ValuePatternId).ok()?;
        let val = pattern.CurrentValue().ok()?.to_string();
        if val.is_empty() { None } else { Some(val) }
    }
}

fn element_summary(el: &IUIAutomationElement) -> (String, String, Option<String>, bool, Option<(i32, i32, i32, i32)>) {
    unsafe {
        let ctrl = el.CurrentControlType().map(|c| c.0).unwrap_or(0);
        let role = control_type_to_role(ctrl).to_string();
        let name = el.CurrentName().map(|b| b.to_string()).unwrap_or_default();
        let secure = el.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false);
        let val = if secure { None } else { read_element_value(el) };
        let rect = el.CurrentBoundingRectangle().ok().map(|r| {
            (
                r.left,
                r.top,
                (r.right - r.left).max(0),
                (r.bottom - r.top).max(0),
            )
        });
        (role, name, val, secure, rect)
    }
}

fn op_focused_text() -> Result<Value, HandsError> {
    let uia = uia_instance()?;
    let el = unsafe { uia.GetFocusedElement() }
        .map_err(|e| HandsError::not_found(format!("No focused UI element: {e}")))?;
    let (role, name, val, secure, rect) = element_summary(&el);
    let front = op_frontmost().ok();
    let app = front
        .as_ref()
        .and_then(|v| v.get("app"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let frame = rect.map(|(x, y, w, h)| json!({ "x": x, "y": y, "w": w, "h": h }));
    Ok(json!({
        "role": role,
        "title": name,
        "value": val,
        "secure": secure,
        "app": app,
        "frame": frame,
    }))
}

fn op_element_at(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let x = require_f64(params, "x")?.round() as i32;
    let y = require_f64(params, "y")?.round() as i32;
    let uia = uia_instance()?;
    let el = unsafe { uia.ElementFromPoint(POINT { x, y }) }
        .map_err(|e| HandsError::not_found(format!("No UI element at ({x}, {y}): {e}")))?;
    let (role, name, val, _secure, rect) = element_summary(&el);
    let frame = rect.map(|(rx, ry, rw, rh)| json!({ "x": rx, "y": ry, "w": rw, "h": rh }));
    Ok(json!({
        "role": role,
        "title": name,
        "value": val,
        "frame": frame,
    }))
}

fn collect_ax_nodes(root: &IUIAutomationElement, uia: &IUIAutomation) -> (Vec<Value>, bool) {
    let mut nodes = Vec::new();
    let mut truncated = false;
    let Ok(walker) = (unsafe { uia.ControlViewWalker() }) else {
        return (nodes, false);
    };
    let mut queue: VecDeque<(IUIAutomationElement, usize)> = VecDeque::new();
    queue.push_back((root.clone(), 0));

    while let Some((el, depth)) = queue.pop_front() {
        if nodes.len() >= MAX_AX_NODES {
            truncated = true;
            break;
        }
        let (role, title, val, _secure, rect) = element_summary(&el);
        let idx = nodes.len();
        let mut node = json!({
            "i": idx,
            "depth": depth,
            "role": role,
            "pressable": is_pressable_role(&role),
        });
        if let Some(obj) = node.as_object_mut() {
            if !title.is_empty() {
                obj.insert("title".to_string(), Value::String(title));
            }
            if let Some(v) = val {
                obj.insert("value".to_string(), Value::String(v));
            }
            if let Some((x, y, w, h)) = rect {
                obj.insert("x".to_string(), json!(x));
                obj.insert("y".to_string(), json!(y));
                obj.insert("w".to_string(), json!(w));
                obj.insert("h".to_string(), json!(h));
            }
        }
        nodes.push(node);

        if depth < MAX_AX_DEPTH {
            let mut child = unsafe { walker.GetFirstChildElement(&el) }.ok();
            while let Some(c) = child {
                let next = unsafe { walker.GetNextSiblingElement(&c) }.ok();
                queue.push_back((c, depth + 1));
                child = next;
            }
        }
    }
    (nodes, truncated)
}

fn op_ax_tree(_params: &Map<String, Value>) -> Result<Value, HandsError> {
    let start = Instant::now();
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        return Err(HandsError::not_found("No foreground window."));
    }
    let mut pid: u32 = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    let app = process_name_for_pid(pid);
    let win_title = window_title(hwnd);
    let uia = uia_instance()?;
    let root = unsafe { uia.ElementFromHandle(hwnd) }
        .map_err(|e| HandsError::internal(format!("ElementFromHandle failed: {e}")))?;
    let (nodes, truncated) = collect_ax_nodes(&root, &uia);
    let tree_ms = start.elapsed().as_millis() as u64;
    Ok(json!({
        "app": app,
        "pid": pid,
        "window": win_title,
        "count": nodes.len(),
        "cached": false,
        "ageMs": 0,
        "treeMs": tree_ms,
        "truncated": truncated,
        "nodes": nodes,
    }))
}

fn op_find_element(params: &Map<String, Value>) -> Result<Value, HandsError> {
    let start = Instant::now();
    let query = get_str(params, "query")
        .or_else(|| get_str(params, "label"))
        .or_else(|| get_str(params, "title"))
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if query.is_empty() {
        return Err(HandsError::bad_request("'query' is required"));
    }
    let tree = op_ax_tree(params)?;
    let app = tree["app"].as_str().unwrap_or("").to_string();
    let window = tree["window"].as_str().unwrap_or("").to_string();
    let tree_ms = tree["treeMs"].as_u64().unwrap_or(0);
    let truncated = tree["truncated"].as_bool().unwrap_or(false);
    let empty_vec = Vec::new();
    let nodes = tree["nodes"].as_array().unwrap_or(&empty_vec);

    let mut exact: Vec<(f64, Value)> = Vec::new();
    let mut fuzzy: Vec<(f64, Value)> = Vec::new();

    for node in nodes {
        let title = node.get("title").and_then(|v| v.as_str()).unwrap_or("");
        let value = node.get("value").and_then(|v| v.as_str()).unwrap_or("");
        let label = if !title.is_empty() { title } else { value };
        if label.is_empty() {
            continue;
        }
        let lower = label.to_ascii_lowercase();
        let score = if lower == query {
            1.0
        } else if lower.contains(&query) {
            0.75
        } else {
            continue;
        };
        let mut enriched = node.clone();
        if let Some(obj) = enriched.as_object_mut() {
            obj.insert("app".to_string(), json!(app));
            obj.insert("score".to_string(), json!(score));
            obj.insert("label".to_string(), json!(label));
            if let (Some(x), Some(y), Some(w), Some(h)) = (
                obj.get("x").and_then(|v| v.as_f64()),
                obj.get("y").and_then(|v| v.as_f64()),
                obj.get("w").and_then(|v| v.as_f64()),
                obj.get("h").and_then(|v| v.as_f64()),
            ) {
                obj.insert("center".to_string(), json!({ "x": x + w / 2.0, "y": y + h / 2.0 }));
            }
        }
        if score >= 1.0 {
            exact.push((score, enriched));
        } else {
            fuzzy.push((score, enriched));
        }
    }

    let (tier, matches) = if !exact.is_empty() {
        ("exact", exact)
    } else if !fuzzy.is_empty() {
        ("fuzzy", fuzzy)
    } else {
        ("none", Vec::new())
    };
    let found = !matches.is_empty();
    let unique = matches.len() == 1;
    let element = matches.first().map(|(_, v)| v.clone());
    let others: Vec<Value> = matches.iter().skip(1).take(5).map(|(_, v)| v.clone()).collect();

    Ok(json!({
        "app": app,
        "window": window,
        "found": found,
        "unique": unique,
        "candidates": matches.len(),
        "tier": tier,
        "element": element,
        "others": others,
        "cached": false,
        "treeMs": tree_ms,
        "nodes": nodes.len(),
        "truncated": truncated,
        "ms": start.elapsed().as_millis() as u64,
    }))
}

pub fn dispatch(op: &str, params: &Map<String, Value>) -> Result<Value, HandsError> {
    match op {
        "displays" => op_displays(),
        "screenshot" => op_screenshot(params),
        "zoom" => op_zoom(params),
        "cursor" => op_cursor(),
        "move" => op_move(params),
        "click" => op_click(params),
        "mouse_down" => op_mouse_down(params),
        "mouse_up" => op_mouse_up(params),
        "drag" => op_drag(params),
        "scroll" => op_scroll(params),
        "type" => op_type(params),
        "key" => op_key(params),
        "hold_key" => op_hold_key(params),
        "frontmost" => op_frontmost(),
        "windows" => op_windows(params),
        "open_app" => op_open_app(params),
        "focus_app" => op_focus_app(params),
        "focused_text" => op_focused_text(),
        "element_at" => op_element_at(params),
        "find_element" => op_find_element(params),
        "ax_tree" => op_ax_tree(params),
        "user_idle" => Ok(json!({ "idleMs": user_idle_ms() })),
        _ => Err(HandsError::bad_request(format!("unknown op '{op}'"))),
    }
}
