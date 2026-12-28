// Node-API entry point. Only the descriptor created by the JS publisher crosses
// this boundary. No paths, user data, descriptor ownership or persistent handles.
use std::ffi::{c_char, c_int, c_void};
use std::io::{Error, ErrorKind};
use std::ptr::null_mut;
use std::time::{Duration, Instant};

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
compile_error!("verify flock constants for this platform first");

type Handle = *mut c_void;
type Callback = unsafe extern "C" fn(Handle, Handle) -> Handle;

extern "C" {
    fn flock(fd: c_int, operation: c_int) -> c_int;
    fn napi_get_cb_info(
        env: Handle,
        info: Handle,
        argc: *mut usize,
        argv: *mut Handle,
        recv: *mut Handle,
        data: *mut Handle,
    ) -> c_int;
    fn napi_get_value_double(env: Handle, val: Handle, out: *mut f64) -> c_int;
    fn napi_create_int32(env: Handle, val: i32, out: *mut Handle) -> c_int;
    fn napi_create_function(
        env: Handle,
        name: *const c_char,
        length: usize,
        cb: Callback,
        data: *mut c_void,
        out: *mut Handle,
    ) -> c_int;
}

fn take_lock(fd: c_int) -> i32 {
    const EXCLUSIVE_NONBLOCKING: c_int = 2 | 4;
    let start = Instant::now();
    let mut waited = 0;
    loop {
        // SAFETY: This syscall takes integer arguments only. The caller has
        // opened its own descriptor for this invocation, and closes it in a
        // finally block, which releases the lock even if publication fails.
        if unsafe { flock(fd, EXCLUSIVE_NONBLOCKING) } == 0 {
            return waited;
        }
        match Error::last_os_error().kind() {
            ErrorKind::WouldBlock | ErrorKind::Interrupted => (),
            _ => return -1,
        }
        if start.elapsed() >= Duration::from_millis(12) {
            return 2;
        }
        waited = 1;
        std::thread::sleep(Duration::from_micros(60));
    }
}

unsafe extern "C" fn acquire(env: Handle, info: Handle) -> Handle {
    let mut n = 1usize;
    let mut arg = null_mut();
    let mut number = -1.0;
    let mut result = null_mut();
    // SAFETY: Supplied by Node, only valid for this call. Accessors do not
    // coerce JS objects and no pointer escapes this function.
    let valid = unsafe {
        napi_get_cb_info(env, info, &mut n, &mut arg, null_mut(), null_mut()) == 0
            && n == 1
            && napi_get_value_double(env, arg, &mut number) == 0
    };
    let code = if valid && number >= 0.0 && number <= c_int::MAX as f64 && number.fract() == 0.0 {
        take_lock(number as c_int)
    } else {
        -1
    };
    if unsafe { napi_create_int32(env, code, &mut result) } != 0 {
        return null_mut();
    }
    result
}

/// # Safety
/// Node invokes this with a live Node-API environment and exports object.
#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: Handle, _exports: Handle) -> Handle {
    let mut result = null_mut();
    let name = c"lockLedgerDirectory";
    if unsafe {
        napi_create_function(
            env,
            name.as_ptr(),
            name.to_bytes().len(),
            acquire,
            null_mut(),
            &mut result,
        )
    } != 0
    {
        return null_mut();
    }
    result
}
