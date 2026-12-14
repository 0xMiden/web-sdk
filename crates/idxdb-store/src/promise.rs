use alloc::format;
use alloc::string::String;

use serde::de::DeserializeOwned;
use serde_wasm_bindgen::from_value;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use wasm_bindgen_futures::js_sys::{self, Promise};

use crate::StoreError;

/// Extracts a human-readable message from a JavaScript error value.
///
/// Formats `Error` / `DOMException` values as `"<name>: <message>"` (falling back to whichever
/// field is non-empty), strings as-is, and other values via `JSON.stringify` before falling back
/// to the `Debug` representation.
pub fn js_error_message(js_error: &JsValue) -> String {
    if let Some(error) = js_error.dyn_ref::<js_sys::Error>() {
        return format_name_and_message(String::from(error.name()), String::from(error.message()));
    }

    if let Some(text) = js_error.as_string() {
        return text;
    }

    if js_error.is_undefined() {
        return String::from("undefined");
    }

    if js_error.is_null() {
        return String::from("null");
    }

    if js_error.is_object() {
        let name = js_sys::Reflect::get(js_error, &JsValue::from_str("name"))
            .ok()
            .and_then(|value| value.as_string())
            .unwrap_or_default();
        let message = js_sys::Reflect::get(js_error, &JsValue::from_str("message"))
            .ok()
            .and_then(|value| value.as_string())
            .unwrap_or_default();
        if !name.is_empty() || !message.is_empty() {
            return format_name_and_message(name, message);
        }
    }

    if let Ok(json) = js_sys::JSON::stringify(js_error)
        && let Some(text) = JsValue::from(json).as_string()
        && !text.is_empty()
    {
        return text;
    }

    format!("{js_error:?}")
}

fn format_name_and_message(name: String, message: String) -> String {
    match (name.is_empty(), message.is_empty()) {
        (false, false) => format!("{name}: {message}"),
        (true, false) => message,
        (false, true) => name,
        (true, true) => String::from("Error"),
    }
}

/// Awaits a JavaScript `Promise` and returns the raw `JsValue` on success.
pub(crate) async fn await_js_value(promise: Promise, ctx: &str) -> Result<JsValue, StoreError> {
    JsFuture::from(promise).await.map_err(|js_error| {
        StoreError::DatabaseError(format!("{ctx}: {}", js_error_message(&js_error)))
    })
}

/// Awaits a JavaScript `Promise` and deserializes the result into `T`.
pub(crate) async fn await_js<T>(promise: Promise, ctx: &str) -> Result<T, StoreError>
where
    T: DeserializeOwned,
{
    let js_value = await_js_value(promise, ctx).await?;
    from_value(js_value)
        .map_err(|err| StoreError::DatabaseError(format!("failed to deserialize ({ctx}): {err:?}")))
}

/// Awaits a JavaScript `Promise` and discards the result.
pub(crate) async fn await_ok(promise: Promise, ctx: &str) -> Result<(), StoreError> {
    let _ = await_js_value(promise, ctx).await?;
    Ok(())
}
