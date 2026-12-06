//! Linux/WebKitGTK pinch bridge.
//!
//! WebKitGTK handles a touchpad pinch in the UI process and zooms the whole
//! webview; JavaScript never sees a cancellable wheel event for it. Here we
//! remove WebKit's handlers from its own `GtkGestureZoom`, keep the gesture
//! attached, and forward its cumulative scale to the frontend as
//! `canvas_pinch`. The canvas then zooms about the pointer, exactly like the
//! browser/Chromium path.
//!
//! Removing another object's signal handlers is the documented workaround for
//! WebKitGTK's missing "disable pinch zoom" setting (wry#544). The gesture
//! itself is not destroyed, so its begin/scale/end signals keep firing.

use gtk::glib::translate::FromGlibPtrNone;
use gtk::prelude::*;
use tauri::{AppHandle, Emitter, WebviewWindow};

/// Event name the frontend subscribes to (`components/CanvasHost.tsx`).
pub const PINCH_EVENT: &str = "canvas_pinch";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PinchPayload {
    /// `begin` | `change` | `end`.
    phase: &'static str,
    /// Cumulative scale since the gesture began (1.0 at the start).
    scale: f64,
    /// Webview-local pointer position, when GTK reports one.
    #[serde(skip_serializing_if = "Option::is_none")]
    x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    y: Option<f64>,
}

fn point(gesture: &gtk::GestureZoom) -> (Option<f64>, Option<f64>) {
    match gesture.point(None) {
        Some((x, y)) => (Some(x), Some(y)),
        None => (None, None),
    }
}

/// Take over the webview's pinch gesture. Call once, from the window's setup:
/// it removes WebKit's page-zoom handlers and installs the forwarding ones.
pub fn install(app: AppHandle, window: &WebviewWindow) {
    let result = window.with_webview(move |webview| {
        let view = webview.inner();
        // SAFETY: `wk-view-zoom-gesture` is WebKitGTK's own gesture object,
        // owned by the webview for its lifetime. We keep that ownership and
        // only drop the signal handlers WebKit installed on it.
        unsafe {
            let Some(raw) = view.data::<gtk::GestureZoom>("wk-view-zoom-gesture") else {
                eprintln!("csim-app: WebKitGTK pinch gesture not found");
                return;
            };
            // `data` is WebKit's raw GObject pointer, not a pointer to a Rust
            // wrapper. Wrap it first; dereferencing the NonNull directly would
            // read the GObject's class pointer as if it were the object.
            let gesture =
                gtk::GestureZoom::from_glib_none(raw.as_ptr() as *mut gtk::ffi::GtkGestureZoom);
            gtk::glib::gobject_ffi::g_signal_handlers_destroy(gesture.as_ptr().cast());
            // WebKit's handlers are gone, so this gesture no longer zooms the
            // page. Our handlers below forward it instead.

            let begin_app = app.clone();
            gesture.connect_begin(move |g, _| {
                g.set_state(gtk::EventSequenceState::Claimed);
                let (x, y) = point(g);
                let _ = begin_app.emit(
                    PINCH_EVENT,
                    PinchPayload {
                        phase: "begin",
                        scale: 1.0,
                        x,
                        y,
                    },
                );
            });

            let change_app = app.clone();
            gesture.connect_scale_changed(move |g, scale| {
                g.set_state(gtk::EventSequenceState::Claimed);
                let (x, y) = point(g);
                let _ = change_app.emit(
                    PINCH_EVENT,
                    PinchPayload {
                        phase: "change",
                        scale,
                        x,
                        y,
                    },
                );
            });

            let end_app = app;
            gesture.connect_end(move |g, _| {
                g.set_state(gtk::EventSequenceState::Claimed);
                let (x, y) = point(g);
                let _ = end_app.emit(
                    PINCH_EVENT,
                    PinchPayload {
                        phase: "end",
                        scale: 1.0,
                        x,
                        y,
                    },
                );
            });
        }
    });
    if let Err(e) = result {
        eprintln!("csim-app: could not install the pinch bridge: {e}");
    }
}
