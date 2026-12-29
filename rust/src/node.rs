//! Minimal bindings to the stable C Node-API. No threads, persistent handles,
//! retained pointers, external buffers, callbacks into JS, or runtime crates.
use super::{decode, scan, Cursor, MAX_SAFE};
use std::ffi::{c_char, c_int, c_void, CStr};
use std::ptr::null_mut;

type Handle = *mut c_void;
type Status = c_int;
type Callback = unsafe extern "C" fn(Handle, Handle) -> Handle;
const UINT8_ARRAY: c_int = 1;

// Plain value descriptor from js_native_api_types.h. Defining own data
// properties avoids invoking inherited setters in the JS environment.
#[repr(C)]
struct Property {
    name: *const c_char,
    key: Handle,
    method: Option<Callback>,
    getter: Option<Callback>,
    setter: Option<Callback>,
    value: Handle,
    attributes: c_int,
    data: Handle,
}

fn property(name: &'static CStr, value: Handle) -> Property {
    Property {
        name: name.as_ptr(),
        key: null_mut(),
        method: None,
        getter: None,
        setter: None,
        value,
        attributes: 7, // napi_default_jsproperty
        data: null_mut(),
    }
}

// Node's js_native_api.h, js_native_api_types.h, node_api.h.
extern "C" {
    fn napi_get_null(env: Handle, out: *mut Handle) -> Status;
    fn napi_get_cb_info(
        env: Handle,
        info: Handle,
        argc: *mut usize,
        argv: *mut Handle,
        recv: *mut Handle,
        data: *mut Handle,
    ) -> Status;
    fn napi_get_value_double(env: Handle, val: Handle, out: *mut f64) -> Status;
    fn napi_get_value_bool(env: Handle, val: Handle, out: *mut bool) -> Status;
    fn napi_is_typedarray(env: Handle, val: Handle, out: *mut bool) -> Status;
    fn napi_get_typedarray_info(
        env: Handle,
        val: Handle,
        kind: *mut c_int,
        length: *mut usize,
        data: *mut Handle,
        backing: *mut Handle,
        offset: *mut usize,
    ) -> Status;
    fn napi_is_arraybuffer(env: Handle, val: Handle, out: *mut bool) -> Status;
    fn napi_create_buffer(env: Handle, len: usize, data: *mut Handle, out: *mut Handle) -> Status;
    fn napi_create_buffer_copy(
        env: Handle,
        len: usize,
        data: *const c_void,
        result_data: *mut Handle,
        out: *mut Handle,
    ) -> Status;
    fn napi_create_object(env: Handle, out: *mut Handle) -> Status;
    fn napi_create_double(env: Handle, num: f64, out: *mut Handle) -> Status;
    fn napi_create_string_utf8(
        env: Handle,
        source: *const c_char,
        length: usize,
        out: *mut Handle,
    ) -> Status;
    fn napi_get_boolean(env: Handle, flag: bool, out: *mut Handle) -> Status;
    fn napi_define_properties(env: Handle, obj: Handle, n: usize, props: *const Property)
        -> Status;
    fn napi_create_function(
        env: Handle,
        name: *const c_char,
        length: usize,
        cb: Callback,
        data: Handle,
        out: *mut Handle,
    ) -> Status;
}

fn ok(status: Status) -> Option<()> {
    (status == 0).then_some(())
}

// SAFETY: env/args must come from a live Node callback.
unsafe fn integer(env: Handle, value: Handle, max: u64) -> Option<u64> {
    let mut x = 0.0;
    unsafe {
        ok(napi_get_value_double(env, value, &mut x))?;
    }
    ((0.0..=max as f64).contains(&x) && x.fract() == 0.0).then_some(x as u64)
}

// SAFETY: valid handles. Return only an unshared Uint8Array's actual view.
// The pointer remains valid until the next JS access or end of this callback.
unsafe fn view(env: Handle, value: Handle) -> Option<(*const u8, usize)> {
    let (mut typed, mut unshared) = (false, false);
    let (mut kind, mut len) = (0, 0);
    let (mut data, mut backing) = (null_mut(), null_mut());
    unsafe {
        ok(napi_is_typedarray(env, value, &mut typed))?;
        if !typed {
            return None;
        }
        ok(napi_get_typedarray_info(
            env,
            value,
            &mut kind,
            &mut len,
            &mut data,
            &mut backing,
            null_mut(),
        ))?;
        ok(napi_is_arraybuffer(env, backing, &mut unshared))?;
    }
    if !unshared || kind != UINT8_ARRAY || data.is_null() || len == 0 || len > isize::MAX as usize {
        return None;
    }
    Some((data.cast(), len))
}

type Args = [Handle; 5];

// SAFETY: current Node environment, args contains rooted callback handles.
unsafe fn invoke_scan(env: Handle, args: Args) -> Option<Handle> {
    let mut in_string = false;
    let mut escape = false;
    // Numeric and boolean accessors never coerce values or invoke JS.
    let (offset, depth, data, len) = unsafe {
        let offset = integer(env, args[1], MAX_SAFE.min(usize::MAX as u64))?;
        let depth = integer(env, args[2], MAX_SAFE)?;
        ok(napi_get_value_bool(env, args[3], &mut in_string))?;
        ok(napi_get_value_bool(env, args[4], &mut escape))?;
        let (data, len) = view(env, args[0])?;
        (offset, depth, data, len)
    };
    let start = Cursor {
        offset: offset as usize,
        depth,
        in_string,
        escape,
    };
    let end = {
        // SAFETY: a live, unshared Uint8Array, rooted by the callback's
        // argument. Node returns the start of the view (including subarray
        // offset). No Node API or JS code executes while the slice is live.
        // It is never modified and never survives this block.
        let bytes = unsafe { std::slice::from_raw_parts(data.cast::<u8>(), len) };
        scan(bytes, start)?
    };

    let mut obj = null_mut();
    let mut props = [
        property(c"offset", null_mut()),
        property(c"depth", null_mut()),
        property(c"inString", null_mut()),
        property(c"escape", null_mut()),
    ];
    // SAFETY: current environment, no borrowed input, static NUL-terminated
    // property names. No Node handle survives the current invocation.
    unsafe {
        ok(napi_create_object(env, &mut obj))?;
        ok(napi_create_double(
            env,
            end.offset as f64,
            &mut props[0].value,
        ))?;
        ok(napi_create_double(
            env,
            end.depth as f64,
            &mut props[1].value,
        ))?;
        ok(napi_get_boolean(env, end.in_string, &mut props[2].value))?;
        ok(napi_get_boolean(env, end.escape, &mut props[3].value))?;
        ok(napi_define_properties(
            env,
            obj,
            props.len(),
            props.as_ptr(),
        ))?;
    }
    Some(obj)
}

// SAFETY: current Node environment, args contains rooted callback handles.
unsafe fn invoke_unmask(env: Handle, args: Args) -> Option<Handle> {
    let (start, n, mask, phase) = unsafe {
        (
            integer(env, args[1], MAX_SAFE.min(usize::MAX as u64))? as usize,
            integer(env, args[2], 1024 * 1024)? as usize,
            integer(env, args[3], u32::MAX as u64)? as u32,
            integer(env, args[4], 3)? as u32,
        )
    };
    let end = start.checked_add(n)?;
    let mut data = null_mut();
    let mut output = null_mut();
    // SAFETY: bounds checked before allocation. Revalidate the original view
    // after allocation. Node gives us a fresh, non-aliasing destination.
    unsafe {
        if n == 0 || end > view(env, args[0])?.1 {
            return None;
        }
        ok(napi_create_buffer(env, n, &mut data, &mut output))?;
        let (src, len) = view(env, args[0])?;
        if data.is_null() || end > len {
            return None;
        }
        let input = std::slice::from_raw_parts(src.add(start), n);
        let dest = std::slice::from_raw_parts_mut(data.cast(), n);
        // No access to Node or JS from this block. Return only fully written bytes.
        decode(input, dest, mask, phase).then_some(output)
    }
}

// SAFETY: only from a rooted callback, after releasing the input borrow.
// Validate the scratch view only on returned terminals. No output access
// for deltas, control events, pending lookahead or an unsupported message.
unsafe fn write_report(
    env: Handle,
    input: Handle,
    output: Handle,
    report: super::usage::Report,
) -> Option<()> {
    let (src, len) = unsafe { view(env, input)? };
    let (dst, size) = unsafe { view(env, output)? };
    if size != 16
        || ((dst as usize) < (src as usize).checked_add(len)?
            && (src as usize) < (dst as usize).checked_add(size)?)
    {
        return None;
    }
    let words = report.map(u32::to_le);
    // SAFETY: the destination is an unshared 16-byte Uint8Array separate
    // from the input. No JS call happens while writing the whole record.
    // Copy as bytes so the output does not need u32 alignment.
    unsafe { std::ptr::copy_nonoverlapping(words.as_ptr().cast::<u8>(), dst.cast_mut(), size) };
    Some(())
}

// SAFETY: arguments are rooted by the Node callback. The input borrow ends
// before invoking any further Node API. No JS data survives the call.
unsafe fn invoke_ws<const USAGE: bool>(env: Handle, args: Args) -> Option<Handle> {
    let mut report = [0; 4];
    let packed = unsafe {
        let start = integer(env, args[1], u32::MAX as u64)? as usize;
        let end = integer(env, args[2], u32::MAX as u64)? as usize;
        let limit = integer(env, args[3], super::ws::MAX_RUN as u64)? as usize;
        let version = if USAGE { 2 } else { integer(env, args[4], 2)? };
        if version == 0 || start >= end || limit == 0 {
            return None;
        }
        let (data, len) = view(env, args[0])?;
        if end > len {
            return None;
        }
        let payload = std::slice::from_raw_parts(data.add(start), end - start);
        if version == 2 {
            super::ws::run::<true>(payload, limit, USAGE.then_some(&mut report))
        } else {
            super::ws::run::<false>(payload, limit, None)
        }
    };
    let mut output = null_mut();
    unsafe {
        ok(napi_create_double(env, packed as f64, &mut output))?;
        if USAGE && matches!(packed >> 36, 258..=260) {
            write_report(env, args[0], args[4], report)?;
        }
    }
    Some(output)
}
unsafe extern "C" fn ws_batch(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_ws::<false>) }
}
unsafe extern "C" fn ws_batch_usage(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_ws::<true>) }
}

// SAFETY: the callback roots the input. No JS calls while borrowing the
// payload. A decoded fallback is an owned Vec independent of the borrowed input.
unsafe fn invoke_payload<const SERVER: bool, const USAGE: bool>(
    env: Handle,
    args: Args,
) -> Option<Handle> {
    let mut report = [0; 4];
    let mut compressed = false;
    let result = unsafe {
        let start = integer(env, args[1], u32::MAX as u64)? as usize;
        ok(napi_get_value_bool(env, args[4], &mut compressed))?;
        let bound = if USAGE && !compressed {
            super::client::MAX_DECODED
        } else {
            super::client::MAX_WIRE
        };
        let n = integer(env, args[2], bound as u64)? as usize;
        let key = if USAGE {
            0
        } else {
            integer(env, args[3], u32::MAX as u64)? as u32
        };
        let (data, len) = view(env, args[0])?;
        if n == 0 || start.checked_add(n)? > len {
            return None;
        }
        let payload = std::slice::from_raw_parts(data.add(start), n);
        if USAGE && !compressed {
            super::ws::plain(payload, &mut report)?
        } else if SERVER {
            if key != 0 || !compressed {
                return None;
            }
            super::ws::message(payload, USAGE.then_some(&mut report))?
        } else {
            super::client::inspect(payload, key, compressed)?
        }
    };

    use super::client::{Observation, MAX_DECODED};
    let result = match result {
        Observation::Create(request) => request,
        Observation::Event { tag, bytes } => {
            let mut output = null_mut();
            // One event tag above its 20-bit decoded length.
            let number = ((tag << 20) | bytes) as f64;
            unsafe {
                ok(napi_create_double(env, number, &mut output))?;
                if USAGE && matches!(tag, 258..=260) {
                    write_report(env, args[0], args[3], report)?;
                }
            }
            return Some(output);
        }
        Observation::TooLarge => {
            let mut output = null_mut();
            // SAFETY: a single exact integer signals a proven over-limit message.
            unsafe {
                ok(napi_create_double(
                    env,
                    (MAX_DECODED + 1) as f64,
                    &mut output,
                ))?;
            }
            return Some(output);
        }
        Observation::Decoded(raw) => {
            if raw.is_empty() || raw.len() > MAX_DECODED {
                return None;
            }
            let mut output = null_mut();
            // SAFETY: Node copies only the initialized bytes, while the owned
            // Rust allocation is still alive. No caller storage is aliased.
            unsafe {
                ok(napi_create_buffer_copy(
                    env,
                    raw.len(),
                    raw.as_ptr().cast(),
                    null_mut(),
                    &mut output,
                ))?;
            }
            return Some(output);
        }
    };
    let mut obj = null_mut();
    let mut props = [
        property(c"model", null_mut()),
        property(c"bytes", null_mut()),
    ];
    // SAFETY: the model is owned, bounded ASCII and copied by Node. Define
    // own properties to avoid inherited setters on the result object.
    unsafe {
        ok(napi_create_object(env, &mut obj))?;
        ok(napi_create_string_utf8(
            env,
            result.model().as_ptr().cast(),
            result.model().len(),
            &mut props[0].value,
        ))?;
        ok(napi_create_double(
            env,
            result.bytes as f64,
            &mut props[1].value,
        ))?;
        ok(napi_define_properties(
            env,
            obj,
            props.len(),
            props.as_ptr(),
        ))?;
    }
    Some(obj)
}

unsafe extern "C" fn ws_client(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_payload::<false, false>) }
}

unsafe extern "C" fn ws_event(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_payload::<true, false>) }
}
unsafe extern "C" fn ws_event_usage(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_payload::<true, true>) }
}

type Operation = unsafe fn(Handle, Args) -> Option<Handle>;

// SAFETY: invoked by Node only, with current handles. Never unwind through C.
unsafe fn invoke(env: Handle, info: Handle, run: Operation) -> Handle {
    unsafe {
        let mut fallback = null_mut();
        if napi_get_null(env, &mut fallback) != 0 {
            return null_mut();
        }
        let mut args = [null_mut(); 5];
        let mut count = args.len();
        if napi_get_cb_info(
            env,
            info,
            &mut count,
            args.as_mut_ptr(),
            null_mut(),
            null_mut(),
        ) != 0
            || count != args.len()
        {
            return fallback;
        }
        std::panic::catch_unwind(|| run(env, args))
            .ok()
            .flatten()
            .unwrap_or(fallback)
    }
}

unsafe extern "C" fn scan_skipped(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_scan) }
}
unsafe extern "C" fn unmask(env: Handle, info: Handle) -> Handle {
    unsafe { invoke(env, info, invoke_unmask) }
}

#[no_mangle]
extern "C" fn node_api_module_get_api_version_v1() -> c_int {
    8
}

#[no_mangle]
unsafe extern "C" fn napi_register_module_v1(env: Handle, exports: Handle) -> Handle {
    // SAFETY: Node passes a live environment and exports object at initialisation.
    for (name, cb) in [
        (c"scanSkipped", scan_skipped as Callback),
        (c"unmask", unmask as Callback),
        (c"wsBatch", ws_batch as Callback),
        (c"wsClient", ws_client as Callback),
        (c"wsEvent", ws_event as Callback),
        (c"wsBatchUsage", ws_batch_usage as Callback),
        (c"wsEventUsage", ws_event_usage as Callback),
    ] {
        let mut function = null_mut();
        unsafe {
            if napi_create_function(
                env,
                name.as_ptr(),
                name.to_bytes().len(),
                cb,
                null_mut(),
                &mut function,
            ) != 0
                || napi_define_properties(env, exports, 1, &property(name, function)) != 0
            {
                return null_mut();
            }
        }
    }
    exports
}
