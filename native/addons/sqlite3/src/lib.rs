use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use neon::prelude::*;
use neon::result::Throw;
use neon::types::buffer::TypedArray;
use num_traits::ToPrimitive;
use rusqlite::{ffi::ErrorCode, types::Value as SqlValue, Connection, OpenFlags};

const OPEN_READONLY: u32 = 0x0000_0001;
const OPEN_READWRITE: u32 = 0x0000_0002;
const OPEN_CREATE: u32 = 0x0000_0004;
const OPEN_URI: u32 = 0x0000_0040;
const OPEN_FULLMUTEX: u32 = 0x0001_0000;
const OPEN_SHAREDCACHE: u32 = 0x0002_0000;
const OPEN_PRIVATECACHE: u32 = 0x0004_0000;
const OPEN_WAL: u32 = 0x0008_0000;

type Shared = Arc<Mutex<Option<Connection>>>;

struct SharedBox {
    conn: Shared,
    active_each: Arc<AtomicUsize>,
}
impl Finalize for SharedBox {}

struct StatementState {
    conn: Shared,
    sql: String,
    params: Mutex<Option<Params>>,
    failed: bool,
    active_each: Arc<AtomicUsize>,
}
impl Finalize for StatementState {}

#[neon::export(name = "OPEN_READONLY")]
const OPEN_READONLY_EXPORT: f64 = OPEN_READONLY as f64;
#[neon::export(name = "OPEN_READWRITE")]
const OPEN_READWRITE_EXPORT: f64 = OPEN_READWRITE as f64;
#[neon::export(name = "OPEN_CREATE")]
const OPEN_CREATE_EXPORT: f64 = OPEN_CREATE as f64;
#[neon::export(name = "OPEN_URI")]
const OPEN_URI_EXPORT: f64 = OPEN_URI as f64;
#[neon::export(name = "OPEN_FULLMUTEX")]
const OPEN_FULLMUTEX_EXPORT: f64 = OPEN_FULLMUTEX as f64;
#[neon::export(name = "OPEN_SHAREDCACHE")]
const OPEN_SHAREDCACHE_EXPORT: f64 = OPEN_SHAREDCACHE as f64;
#[neon::export(name = "OPEN_PRIVATECACHE")]
const OPEN_PRIVATECACHE_EXPORT: f64 = OPEN_PRIVATECACHE as f64;
#[neon::export(name = "OPEN_WAL")]
const OPEN_WAL_EXPORT: f64 = OPEN_WAL as f64;

#[neon::main]
fn main(mut cx: ModuleContext) -> NeonResult<()> {
    neon::registered().export(&mut cx)?;
    let exports = cx.exports_object()?;
    let statement = exports.get::<JsFunction, _, _>(&mut cx, "Statement")?;
    let prototype = statement.get::<JsObject, _, _>(&mut cx, "prototype")?;
    add_statement_methods(&mut cx, prototype)?;
    Ok(())
}

#[neon::export(name = "Database")]
fn database<'cx>(cx: &mut FunctionContext<'cx>) -> JsResult<'cx, JsValue> {
    let this = cx.this::<JsObject>()?;
    let filename = cx.argument::<JsString>(0)?.value(cx);
    let mut mode = OPEN_READWRITE | OPEN_CREATE;
    let mut callback = None;

    if let Some(value) = cx.argument_opt(1) {
        if let Ok(number) = value.downcast::<JsNumber, _>(cx) {
            mode = number.value(cx) as u32;
        } else if let Ok(function) = value.downcast::<JsFunction, _>(cx) {
            callback = Some(function);
        }
    }
    if let Some(value) = cx.argument_opt(2) {
        if let Ok(function) = value.downcast::<JsFunction, _>(cx) {
            callback = Some(function);
        }
    }

    let conn = match open_connection(&filename, mode) {
        Ok(conn) => conn,
        Err(error) => {
            if let Some(callback) = callback {
                let error = error_object(cx, &error)?;
                let undefined = cx.undefined().upcast::<JsValue>();
                defer_callback(cx, callback, undefined, vec![error])?;
            } else {
                return cx.throw_error(error_text(&error));
            }
            return Ok(this.upcast::<JsValue>());
        }
    };

    let shared: Shared = Arc::new(Mutex::new(Some(conn)));
    let active_each = Arc::new(AtomicUsize::new(0));
    let boxed = JsBox::new(
        cx,
        SharedBox {
            conn: Arc::clone(&shared),
            active_each: Arc::clone(&active_each),
        },
    );
    this.set(cx, "__sqlite3", boxed)?;
    let exec_conn = Arc::clone(&shared);
    set_method(cx, this, "exec", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let sql = cx.argument::<JsString>(0)?.value(&mut cx);
        let callback = function_arg(&mut cx, 1);
        let result = with_connection(&exec_conn, |conn| {
            conn.execute_batch(&sql)?;
            Ok(())
        });
        finish(&mut cx, callback.as_ref(), result)?;
        Ok(this.upcast::<JsValue>())
    })?;
    let serial_conn = Arc::clone(&shared);
    set_method(cx, this, "serialize", move |mut cx| {
        let _ = &serial_conn;
        let this = cx.this::<JsObject>()?;
        if let Some(callback) = function_arg(&mut cx, 0) {
            callback.call(&mut cx, this, Vec::<Handle<JsValue>>::new())?;
        }
        Ok(this.upcast::<JsValue>())
    })?;
    let close_conn = Arc::clone(&shared);
    let close_active = Arc::clone(&active_each);
    set_method(cx, this, "close", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let callback = function_arg(&mut cx, 0);
        if close_active.load(Ordering::SeqCst) > 0 {
            let error = rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error {
                    code: rusqlite::ffi::ErrorCode::DatabaseBusy,
                    extended_code: 5,
                },
                Some("database is locked".to_string()),
            );
            let value = error_object(&mut cx, &error)?;
            if let Some(callback) = callback.as_ref() {
                defer_callback_later(&mut cx, *callback, this.upcast(), vec![value])?;
            } else {
                return cx.throw_error(error_text(&error));
            }
            return Ok(this.upcast::<JsValue>());
        }
        let result = close_connection(&close_conn);
        finish(&mut cx, callback.as_ref(), result)?;
        Ok(this.upcast::<JsValue>())
    })?;
    let run_conn = Arc::clone(&shared);
    set_method(cx, this, "_run", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let sql = cx.argument::<JsString>(0)?.value(&mut cx);
        let length = cx.len();
        let callback = if length > 0 {
            function_arg(&mut cx, length - 1)
        } else {
            None
        };
        let value_count = length.saturating_sub(usize::from(callback.is_some()));
        let mut values = Vec::new();
        for index in 1..value_count {
            values.push(cx.argument::<JsValue>(index)?);
        }
        let params = if values.is_empty() {
            None
        } else {
            Some(value_params_many(&mut cx, values)?)
        };
        let result = with_connection(&run_conn, |conn| {
            let mut stmt = conn.prepare_cached(&sql)?;
            bind_params_owned(&mut stmt, params)?;
            let changes = stmt.raw_execute()?;
            Ok((conn.last_insert_rowid(), changes))
        });
        match result {
            Ok((last_id, changes)) => {
                if let Some(callback) = callback.as_ref() {
                    let value = cx.number(last_id.to_f64().unwrap_or(0.0));
                    this.set(&mut cx, "lastID", value)?;
                    let value = cx.number(changes.to_f64().unwrap_or(0.0));
                    this.set(&mut cx, "changes", value)?;
                    let null = cx.null().upcast::<JsValue>();
                    defer_callback(&mut cx, *callback, this.upcast(), vec![null])?;
                }
            }
            Err(error) => {
                if let Some(callback) = callback.as_ref() {
                    let value = error_object(&mut cx, &error)?;
                    defer_callback(&mut cx, *callback, this.upcast(), vec![value])?;
                } else {
                    return cx.throw_error(error_text(&error));
                }
            }
        }
        Ok(this.upcast::<JsValue>())
    })?;
    let get_conn = Arc::clone(&shared);
    set_method(cx, this, "_get", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let sql = cx.argument::<JsString>(0)?.value(&mut cx);
        query_database(&mut cx, &get_conn, &sql, true, this)
    })?;
    let all_conn = Arc::clone(&shared);
    set_method(cx, this, "_all", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let sql = cx.argument::<JsString>(0)?.value(&mut cx);
        query_database(&mut cx, &all_conn, &sql, false, this)
    })?;
    let configure_conn = Arc::clone(&shared);
    set_method(cx, this, "configure", move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let option = cx.argument::<JsString>(0)?.value(&mut cx);
        if option == "busyTimeout" {
            if let Ok(value) = cx.argument::<JsNumber>(1) {
                let ms = value.value(&mut cx).max(0.0) as u64;
                let _ = with_connection(&configure_conn, |conn| {
                    conn.busy_timeout(Duration::from_millis(ms))?;
                    Ok(())
                });
            }
        }
        Ok(this.upcast::<JsValue>())
    })?;
    for name in ["parallelize", "wait"] {
        let function = JsFunction::new(cx, move |mut cx| {
            let this = cx.this::<JsObject>()?;
            if let Some(callback) = function_arg(&mut cx, 0) {
                let null = cx.null().upcast::<JsValue>();
                defer_callback(&mut cx, callback, this.upcast(), vec![null])?;
            }
            Ok(this.upcast::<JsValue>())
        })?;
        this.set(cx, name, function)?;
    }

    if let Some(callback) = callback {
        let global = cx.global_object();
        let queue = global.get::<JsFunction, _, _>(cx, "queueMicrotask")?;
        queue.call(cx, global, vec![callback.upcast()])?;
    }
    Ok(this.upcast())
}

fn set_method<'cx, C, F>(
    cx: &mut C,
    this: Handle<'cx, JsObject>,
    name: &str,
    function: F,
) -> NeonResult<()>
where
    C: Context<'cx>,
    F: for<'a> Fn(FunctionContext<'a>) -> JsResult<'a, JsValue> + 'static,
{
    let function = JsFunction::new(cx, function)?;
    this.set(cx, name, function)?;
    Ok(())
}

fn query_database<'cx>(
    cx: &mut FunctionContext<'cx>,
    conn: &Shared,
    sql: &str,
    single: bool,
    this: Handle<'cx, JsObject>,
) -> NeonResult<Handle<'cx, JsValue>> {
    let length = cx.len();
    let callback = if length > 1 {
        function_arg(cx, length - 1)
    } else {
        None
    };
    let value_count = length.saturating_sub(1 + usize::from(callback.is_some()));
    let mut values = Vec::new();
    for index in 1..=value_count {
        values.push(cx.argument::<JsValue>(index)?);
    }
    let params = if values.is_empty() {
        None
    } else {
        Some(value_params_many(cx, values)?)
    };
    let query_result: Result<Handle<JsValue>, QueryError> =
        query_js(cx, conn, sql, params.as_ref(), single);
    match query_result {
        Ok(value) => {
            if let Some(callback) = callback {
                let null = cx.null().upcast::<JsValue>();
                let mut call = callback.bind(cx);
                call.this(this)?.args((null, value))?.exec()?;
            }
        }
        Err(QueryError::Sqlite(error)) => {
            if let Some(callback) = callback {
                let value = error_object(cx, &error)?;
                let mut call = callback.bind(cx);
                call.this(this)?.args((value,))?.exec()?;
            } else {
                return cx.throw_error(error_text(&error));
            }
        }
        Err(QueryError::Neon(error)) => return Err(error),
    }
    Ok(this.upcast())
}

fn add_statement_methods<'cx, C: Context<'cx>>(
    cx: &mut C,
    methods: Handle<'cx, JsObject>,
) -> NeonResult<()> {
    set_method(cx, methods, "bind", |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        let params = parse_params(&mut cx)?;
        *state
            .params
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(params);
        Ok(this.upcast::<JsValue>())
    })?;
    set_method(cx, methods, "run", |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        let conn = Arc::clone(&state.conn);
        let sql = state.sql.clone();
        let (params, callback) = statement_args(&mut cx, &state.params)?;
        let result = with_connection(&conn, |conn| {
            let mut stmt = conn.prepare_cached(&sql)?;
            bind_params_owned(&mut stmt, params)?;
            let changes = stmt.raw_execute()?;
            Ok((conn.last_insert_rowid(), changes))
        });
        match result {
            Ok((last_id, changes)) => {
                let last_id = cx.number(last_id.to_f64().unwrap_or(0.0));
                this.set(&mut cx, "lastID", last_id)?;
                let changes = cx.number(changes.to_f64().unwrap_or(0.0));
                this.set(&mut cx, "changes", changes)?;
                if let Some(callback) = callback.as_ref() {
                    let null = cx.null().upcast::<JsValue>();
                    defer_callback(&mut cx, *callback, this.upcast(), vec![null])?;
                }
            }
            Err(error) => {
                if let Some(callback) = callback.as_ref() {
                    let value = error_object(&mut cx, &error)?;
                    defer_callback(&mut cx, *callback, this.upcast(), vec![value])?;
                } else {
                    return cx.throw_error(error_text(&error));
                }
            }
        }
        Ok(this.upcast::<JsValue>())
    })?;
    set_method(cx, methods, "reset", |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        *state
            .params
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        if let Some(callback) = function_arg(&mut cx, 0) {
            let null = cx.null().upcast::<JsValue>();
            defer_callback(&mut cx, callback, this.upcast(), vec![null])?;
        }
        Ok(this.upcast::<JsValue>())
    })?;
    set_method(cx, methods, "finalize", |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        if let Some(callback) = function_arg(&mut cx, 0) {
            let null = cx.null().upcast::<JsValue>();
            defer_callback(&mut cx, callback, this.upcast(), vec![null])?;
        }
        Ok(this.upcast::<JsValue>())
    })?;
    add_query_method(cx, methods, "get", true)?;
    add_query_method(cx, methods, "all", false)?;
    add_each_method(cx, methods)?;
    Ok(())
}

#[neon::export(name = "Backup")]
fn backup<'cx>(cx: &mut FunctionContext<'cx>) -> JsResult<'cx, JsValue> {
    let this = cx.this::<JsObject>()?;
    Ok(this.upcast())
}

#[neon::export(name = "Statement")]
fn statement<'cx>(cx: &mut FunctionContext<'cx>) -> JsResult<'cx, JsValue> {
    let this = cx.this::<JsObject>()?;
    let database = cx.argument::<JsObject>(0)?;
    let boxed = database.get::<JsBox<SharedBox>, _, _>(cx, "__sqlite3")?;
    let connection = boxed.conn.clone();
    let active_each = Arc::clone(&boxed.active_each);
    let sql = cx.argument::<JsString>(1)?.value(cx);
    let mut failed = false;
    if let Some(error_callback) = cx
        .argument_opt(2)
        .and_then(|value| value.downcast::<JsFunction, _>(cx).ok())
    {
        if let Err(error) = with_connection(&connection, |conn| {
            conn.prepare_cached(&sql)?;
            Ok(())
        }) {
            failed = true;
            let error = error_object(cx, &error)?;
            defer_callback(cx, error_callback, this.upcast(), vec![error])?;
        }
    }
    let state = StatementState {
        conn: Arc::clone(&connection),
        sql,
        params: Mutex::new(None),
        failed,
        active_each,
    };
    let state = JsBox::new(cx, state);
    this.set(cx, "__sqlite3", state)?;
    Ok(this.upcast())
}

fn add_query_method<'cx, C: Context<'cx>>(
    cx: &mut C,
    methods: Handle<'cx, JsObject>,
    name: &'static str,
    single: bool,
) -> NeonResult<()> {
    let function = JsFunction::new(cx, move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        let connection = Arc::clone(&state.conn);
        let sql = state.sql.clone();
        let (params, callback) = statement_args(&mut cx, &state.params)?;
        let query_result: Result<Handle<JsValue>, QueryError> =
            query_js(&mut cx, &connection, &sql, params.as_ref(), single);
        match query_result {
            Ok(value) => {
                if let Some(callback) = callback {
                    let null = cx.null().upcast::<JsValue>();
                    defer_callback(&mut cx, callback, this.upcast(), vec![null, value])?;
                }
            }
            Err(QueryError::Sqlite(error)) => {
                if callback.is_some() {
                    let value = error_object(&mut cx, &error)?;
                    if let Some(callback) = callback.as_ref() {
                        defer_callback(&mut cx, *callback, this.upcast(), vec![value])?;
                    }
                } else {
                    return cx.throw_error(error_text(&error));
                }
            }
            Err(QueryError::Neon(error)) => return Err(error),
        }
        Ok(this.upcast::<JsValue>())
    })?;
    methods.set(cx, name, function)?;
    Ok(())
}

fn add_each_method<'cx, C: Context<'cx>>(
    cx: &mut C,
    methods: Handle<'cx, JsObject>,
) -> NeonResult<()> {
    let function = JsFunction::new(cx, move |mut cx| {
        let this = cx.this::<JsObject>()?;
        let state = this.get::<JsBox<StatementState>, _, _>(&mut cx, "__sqlite3")?;
        if state.failed {
            return Ok(this.upcast::<JsValue>());
        }
        let connection = Arc::clone(&state.conn);
        let sql = state.sql.clone();
        let bound = &state.params;
        let length = cx.len();
        let complete = if length > 0 {
            function_arg(&mut cx, length - 1)
        } else {
            None
        };
        let callback = if length > 1 {
            function_arg(&mut cx, length - 2)
        } else {
            None
        };
        let value_count = length
            .saturating_sub(usize::from(callback.is_some()) + usize::from(complete.is_some()));
        let mut values = Vec::new();
        for index in 0..value_count {
            let value = cx.argument::<JsValue>(index)?;
            values.push(value);
        }
        let params = if values.is_empty() {
            bound
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone()
        } else {
            Some(value_params_many(&mut cx, values)?)
        };
        let active = Arc::clone(&state.active_each);
        let query_result: Result<Handle<JsValue>, QueryError> =
            query_js(&mut cx, &connection, &sql, params.as_ref(), false);
        if callback.is_none() && complete.is_none() {
            match query_result {
                Ok(_) => {}
                Err(QueryError::Sqlite(error)) => return cx.throw_error(error_text(&error)),
                Err(QueryError::Neon(error)) => return Err(error),
            }
        } else {
            active.fetch_add(1, Ordering::SeqCst);
            match query_result {
                Ok(value) => {
                    let array = value.downcast_or_throw::<JsArray, _>(&mut cx)?;
                    schedule_each_rows(
                        &mut cx,
                        array,
                        callback,
                        complete,
                        this,
                        Arc::clone(&active),
                    )?;
                }
                Err(QueryError::Sqlite(error)) => {
                    schedule_each_error(
                        &mut cx,
                        error,
                        callback,
                        complete,
                        this,
                        Arc::clone(&active),
                    )?;
                }
                Err(QueryError::Neon(error)) => {
                    active.fetch_sub(1, Ordering::SeqCst);
                    return Err(error);
                }
            }
        }
        Ok(this.upcast::<JsValue>())
    })?;
    methods.set(cx, "each", function)?;
    Ok(())
}

fn defer_callback_later<'cx>(
    cx: &mut FunctionContext<'cx>,
    callback: Handle<'cx, JsFunction>,
    this: Handle<'cx, JsValue>,
    args: Vec<Handle<'cx, JsValue>>,
) -> NeonResult<()> {
    let bind = callback.get::<JsFunction, _, _>(cx, "bind")?;
    let mut bound = Vec::with_capacity(args.len() + 1);
    bound.push(this);
    bound.extend(args);
    let bound = bind.call(cx, callback, bound)?;
    let global = cx.global_object();
    let set_immediate = global.get::<JsFunction, _, _>(cx, "setImmediate")?;
    set_immediate.call(cx, global, vec![bound])?;
    Ok(())
}

struct EachGuard(Arc<AtomicUsize>);
impl Drop for EachGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn set_immediate<'cx>(
    cx: &mut FunctionContext<'cx>,
    function: Handle<'cx, JsFunction>,
) -> NeonResult<()> {
    let global = cx.global_object();
    let set_immediate = global.get::<JsFunction, _, _>(cx, "setImmediate")?;
    set_immediate.call(cx, global, vec![function.upcast()])?;
    Ok(())
}

fn schedule_each_rows<'cx>(
    cx: &mut FunctionContext<'cx>,
    array: Handle<'cx, JsArray>,
    callback: Option<Handle<'cx, JsFunction>>,
    complete: Option<Handle<'cx, JsFunction>>,
    this: Handle<'cx, JsObject>,
    active: Arc<AtomicUsize>,
) -> NeonResult<()> {
    let state = RefCell::new(Some((
        array.root(cx),
        callback.map(|callback| callback.root(cx)),
        complete.map(|callback| callback.root(cx)),
        this.root(cx),
        EachGuard(active),
    )));
    let task = JsFunction::new(cx, move |mut cx| {
        let Some((array, callback, complete, this, _guard)) = state.borrow_mut().take() else {
            return Ok(cx.undefined());
        };
        let array = array.into_inner(&mut cx);
        let this = this.into_inner(&mut cx);
        let length = array.len(&mut cx);
        if let Some(callback) = callback {
            let callback = callback.into_inner(&mut cx);
            for index in 0..length {
                let row = array.get::<JsValue, _, _>(&mut cx, index)?;
                let null = cx.null().upcast::<JsValue>();
                callback.call(&mut cx, this, vec![null, row])?;
            }
        }
        if let Some(complete) = complete {
            let complete = complete.into_inner(&mut cx);
            let null = cx.null().upcast::<JsValue>();
            let count = cx
                .number(length.to_f64().unwrap_or(0.0))
                .upcast::<JsValue>();
            complete.call(&mut cx, this, vec![null, count])?;
        }
        Ok(cx.undefined())
    })?;
    set_immediate(cx, task)
}

fn schedule_each_error<'cx>(
    cx: &mut FunctionContext<'cx>,
    error: rusqlite::Error,
    callback: Option<Handle<'cx, JsFunction>>,
    complete: Option<Handle<'cx, JsFunction>>,
    this: Handle<'cx, JsObject>,
    active: Arc<AtomicUsize>,
) -> NeonResult<()> {
    let state = RefCell::new(Some((
        error,
        callback.map(|callback| callback.root(cx)),
        complete.map(|callback| callback.root(cx)),
        this.root(cx),
        EachGuard(active),
    )));
    let task = JsFunction::new(cx, move |mut cx| {
        let Some((error, callback, complete, this, _guard)) = state.borrow_mut().take() else {
            return Ok(cx.undefined());
        };
        let this = this.into_inner(&mut cx);
        let value = error_object(&mut cx, &error)?;
        if let Some(callback) = callback {
            let callback = callback.into_inner(&mut cx);
            callback.call(&mut cx, this, vec![value])?;
        }
        if let Some(complete) = complete {
            let complete = complete.into_inner(&mut cx);
            let value = error_object(&mut cx, &error)?;
            complete.call(&mut cx, this, vec![value])?;
        }
        Ok(cx.undefined())
    })?;
    set_immediate(cx, task)
}

fn function_arg<'cx>(
    cx: &mut FunctionContext<'cx>,
    index: usize,
) -> Option<Handle<'cx, JsFunction>> {
    cx.argument_opt(index)
        .and_then(|value| value.downcast::<JsFunction, _>(cx).ok())
}

fn defer_callback<'cx>(
    cx: &mut FunctionContext<'cx>,
    callback: Handle<'cx, JsFunction>,
    this: Handle<'cx, JsValue>,
    args: Vec<Handle<'cx, JsValue>>,
) -> NeonResult<()> {
    let bind = callback.get::<JsFunction, _, _>(cx, "bind")?;
    let mut bound = Vec::with_capacity(args.len() + 1);
    bound.push(this);
    bound.extend(args);
    let bound = bind.call(cx, callback, bound)?;
    let global = cx.global_object();
    let queue = global.get::<JsFunction, _, _>(cx, "queueMicrotask")?;
    queue.call(cx, global, vec![bound])?;
    Ok(())
}

fn call_callback<'cx>(
    cx: &mut FunctionContext<'cx>,
    callback: Option<&Handle<'cx, JsFunction>>,
    error: Option<Handle<'cx, JsValue>>,
) -> NeonResult<()> {
    if let Some(callback) = callback {
        let this = cx.undefined();
        let arg = match error {
            Some(error) => error,
            None => cx.null().upcast(),
        };
        defer_callback(cx, *callback, this.upcast(), vec![arg])?;
    }
    Ok(())
}

fn finish<'cx>(
    cx: &mut FunctionContext<'cx>,
    callback: Option<&Handle<'cx, JsFunction>>,
    result: rusqlite::Result<()>,
) -> NeonResult<()> {
    match result {
        Ok(()) => call_callback(cx, callback, None),
        Err(error) => {
            let value = error_object(cx, &error)?;
            call_callback(cx, callback, Some(value))
        }
    }
}

fn statement_args<'cx>(
    cx: &mut FunctionContext<'cx>,
    bound: &Mutex<Option<Params>>,
) -> NeonResult<(Option<Params>, Option<Handle<'cx, JsFunction>>)> {
    let mut callback = None;
    let mut values = Vec::new();
    for index in 0..cx.len() {
        let value = cx.argument::<JsValue>(index)?;
        if index + 1 == cx.len() {
            if let Ok(function) = value.downcast::<JsFunction, _>(cx) {
                callback = Some(function);
                continue;
            }
        }
        values.push(value);
    }
    let params = if values.is_empty() {
        bound
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    } else if values.len() == 1 {
        Some(value_params(cx, values[0])?)
    } else {
        Some(Params::Positional(
            values
                .into_iter()
                .map(|value| param(cx, value))
                .collect::<Vec<_>>(),
        ))
    };
    Ok((params, callback))
}

fn parse_params(cx: &mut FunctionContext) -> NeonResult<Params> {
    let values = (0..cx.len())
        .map(|index| cx.argument::<JsValue>(index))
        .collect::<NeonResult<Vec<_>>>()?;
    value_params_many(cx, values)
}

#[derive(Clone)]
enum Params {
    Positional(Vec<Param>),
    Named(Vec<(String, Param)>),
}

#[derive(Clone)]
enum Param {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

fn value_params(cx: &mut FunctionContext, value: Handle<JsValue>) -> NeonResult<Params> {
    if let Ok(array) = value.downcast::<JsArray, _>(cx) {
        let mut values = Vec::new();
        for index in 0..array.len(cx) {
            let value = array.get(cx, index)?;
            values.push(param(cx, value));
        }
        return Ok(Params::Positional(values));
    }
    if let Ok(object) = value.downcast::<JsObject, _>(cx) {
        let mut values = Vec::new();
        for key in object.get_own_property_names(cx)?.to_vec(cx)? {
            let key = key.downcast_or_throw::<JsString, _>(cx)?.value(cx);
            let stored = object.get(cx, key.as_str())?;
            values.push((key, param(cx, stored)));
        }
        return Ok(Params::Named(values));
    }
    Ok(Params::Positional(vec![param(cx, value)]))
}

fn value_params_many(cx: &mut FunctionContext, values: Vec<Handle<JsValue>>) -> NeonResult<Params> {
    if values.len() == 1 {
        value_params(cx, values[0])
    } else {
        Ok(Params::Positional(
            values
                .into_iter()
                .map(|value| param(cx, value))
                .collect::<Vec<_>>(),
        ))
    }
}

fn param(cx: &mut FunctionContext, value: Handle<JsValue>) -> Param {
    if value.is_a::<JsNull, _>(cx) || value.is_a::<JsUndefined, _>(cx) {
        Param::Null
    } else if let Ok(number) = value.downcast::<JsNumber, _>(cx) {
        let value = number.value(cx);
        if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_992.0 {
            Param::Integer(value as i64)
        } else {
            Param::Real(value)
        }
    } else if let Ok(boolean) = value.downcast::<JsBoolean, _>(cx) {
        Param::Integer(i64::from(boolean.value(cx)))
    } else if let Ok(string) = value.downcast::<JsString, _>(cx) {
        Param::Text(string.value(cx))
    } else if let Ok(buffer) = value.downcast::<JsBuffer, _>(cx) {
        Param::Blob(buffer.as_slice(cx).to_vec())
    } else if let Ok(array) = value.downcast::<JsArray, _>(cx) {
        let mut bytes = Vec::new();
        for index in 0..array.len(cx) {
            if let Ok(number) = array.get::<JsNumber, _, _>(cx, index) {
                bytes.push(number.value(cx) as u8);
            }
        }
        Param::Blob(bytes)
    } else {
        Param::Null
    }
}

fn sql_value(value: &Param) -> SqlValue {
    match value {
        Param::Null => SqlValue::Null,
        Param::Integer(value) => SqlValue::Integer(*value),
        Param::Real(value) => SqlValue::Real(*value),
        Param::Text(value) => SqlValue::Text(value.clone()),
        Param::Blob(value) => SqlValue::Blob(value.clone()),
    }
}

fn bind_params(
    stmt: &mut rusqlite::Statement<'_>,
    params: Option<&Params>,
) -> rusqlite::Result<()> {
    match params {
        None => Ok(()),
        Some(Params::Positional(values)) => {
            for (index, value) in values.iter().enumerate() {
                stmt.raw_bind_parameter(index + 1, sql_value(value))?;
            }
            Ok(())
        }
        Some(Params::Named(values)) => {
            for (name, value) in values {
                let candidates = [
                    format!(":{name}"),
                    format!("${name}"),
                    format!("@{name}"),
                    name.clone(),
                ];
                let mut index = None;
                for candidate in candidates {
                    if let Some(found) = stmt.parameter_index(&candidate)? {
                        index = Some(found);
                        break;
                    }
                }
                let Some(index) = index else {
                    return Err(rusqlite::Error::InvalidParameterName(name.clone()));
                };
                stmt.raw_bind_parameter(index, sql_value(value))?;
            }
            Ok(())
        }
    }
}

enum QueryError {
    Sqlite(rusqlite::Error),
    Neon(Throw),
}

impl From<rusqlite::Error> for QueryError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

impl From<Throw> for QueryError {
    fn from(error: Throw) -> Self {
        Self::Neon(error)
    }
}

fn with_query_connection<T>(
    shared: &Shared,
    action: impl FnOnce(&mut Connection) -> Result<T, QueryError>,
) -> Result<T, QueryError> {
    let mut guard = shared.lock().map_err(|_| {
        QueryError::Sqlite(rusqlite::Error::InvalidParameterName(
            "connection lock poisoned".into(),
        ))
    })?;
    let Some(connection) = guard.as_mut() else {
        return Err(QueryError::Sqlite(rusqlite::Error::InvalidParameterName(
            "database is closed".into(),
        )));
    };
    action(connection)
}

fn row_js<'cx>(
    cx: &mut FunctionContext<'cx>,
    keys: &[Handle<'cx, JsString>],
    row: &rusqlite::Row<'_>,
) -> Result<Handle<'cx, JsValue>, QueryError> {
    let object = cx.empty_object();
    for (index, key) in keys.iter().enumerate() {
        let value = match row.get_ref(index)? {
            rusqlite::types::ValueRef::Null => cx.null().upcast::<JsValue>(),
            rusqlite::types::ValueRef::Integer(value) => {
                cx.number(value.to_f64().unwrap_or(0.0)).upcast::<JsValue>()
            }
            rusqlite::types::ValueRef::Real(value) => cx.number(value).upcast::<JsValue>(),
            rusqlite::types::ValueRef::Text(value) => match std::str::from_utf8(value) {
                Ok(text) => cx.string(text).upcast::<JsValue>(),
                Err(_) => cx
                    .string(String::from_utf8_lossy(value))
                    .upcast::<JsValue>(),
            },
            rusqlite::types::ValueRef::Blob(value) => {
                let mut buffer = cx.buffer(value.len())?;
                buffer.as_mut_slice(cx).copy_from_slice(value);
                buffer.upcast()
            }
        };
        object.set(cx, *key, value)?;
    }
    Ok(object.upcast())
}

fn query_js<'cx>(
    cx: &mut FunctionContext<'cx>,
    conn: &Shared,
    sql: &str,
    params: Option<&Params>,
    single: bool,
) -> Result<Handle<'cx, JsValue>, QueryError> {
    with_query_connection(conn, |conn| {
        let mut stmt = conn.prepare_cached(sql)?;
        bind_params(&mut stmt, params)?;
        let keys: Vec<_> = stmt.column_names().map(|name| cx.string(name)).collect();
        let mut rows = stmt.raw_query();
        if single {
            return match rows.next()? {
                Some(row) => row_js(cx, &keys, row),
                None => Ok(cx.undefined().upcast()),
            };
        }
        let array = cx.empty_array();
        let mut index = 0;
        while let Some(row) = rows.next()? {
            let value = row_js(cx, &keys, row)?;
            array.set(cx, index, value)?;
            index += 1;
        }
        Ok(array.upcast())
    })
}

fn bind_named_params(
    stmt: &mut rusqlite::Statement<'_>,
    values: Vec<(String, Param)>,
) -> rusqlite::Result<()> {
    for (name, value) in values {
        let candidates = [
            format!(":{name}"),
            format!("${name}"),
            format!("@{name}"),
            name.clone(),
        ];
        let mut index = None;
        for candidate in candidates {
            if let Some(found) = stmt.parameter_index(&candidate)? {
                index = Some(found);
                break;
            }
        }
        let Some(index) = index else {
            return Err(rusqlite::Error::InvalidParameterName(name));
        };
        stmt.raw_bind_parameter(index, sql_value_owned(value))?;
    }
    Ok(())
}

fn sql_value_owned(value: Param) -> SqlValue {
    match value {
        Param::Null => SqlValue::Null,
        Param::Integer(value) => SqlValue::Integer(value),
        Param::Real(value) => SqlValue::Real(value),
        Param::Text(value) => SqlValue::Text(value),
        Param::Blob(value) => SqlValue::Blob(value),
    }
}

fn bind_params_owned(
    stmt: &mut rusqlite::Statement<'_>,
    params: Option<Params>,
) -> rusqlite::Result<()> {
    match params {
        None => Ok(()),
        Some(Params::Positional(values)) => {
            for (index, value) in values.into_iter().enumerate() {
                stmt.raw_bind_parameter(index + 1, sql_value_owned(value))?;
            }
            Ok(())
        }
        Some(Params::Named(values)) => bind_named_params(stmt, values),
    }
}

fn error_object<'cx, C: Context<'cx>>(
    cx: &mut C,
    error: &rusqlite::Error,
) -> NeonResult<Handle<'cx, JsValue>> {
    let (code, errno) = match error.sqlite_error() {
        Some(error) => (error_code_name(error.code), error.extended_code),
        None => ("SQLITE_ERROR", 1),
    };
    let object = cx.empty_object();
    let code = cx.string(code);
    object.set(cx, "code", code)?;
    let errno = cx.number(f64::from(errno));
    object.set(cx, "errno", errno)?;
    let message = cx.string(error.to_string());
    object.set(cx, "message", message)?;
    Ok(object.upcast())
}

fn error_text(error: &rusqlite::Error) -> String {
    error.to_string()
}

fn open_connection(path: &str, flags: u32) -> rusqlite::Result<Connection> {
    let mut open = OpenFlags::empty();
    if flags & OPEN_READONLY != 0 {
        open |= OpenFlags::SQLITE_OPEN_READ_ONLY;
    } else {
        open |= OpenFlags::SQLITE_OPEN_READ_WRITE;
    }
    if flags & OPEN_CREATE != 0 {
        open |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    if flags & OPEN_URI != 0 {
        open |= OpenFlags::SQLITE_OPEN_URI;
    }
    if flags & OPEN_FULLMUTEX != 0 {
        open |= OpenFlags::SQLITE_OPEN_FULL_MUTEX;
    }
    if flags & OPEN_SHAREDCACHE != 0 {
        open |= OpenFlags::SQLITE_OPEN_SHARED_CACHE;
    }
    if flags & OPEN_PRIVATECACHE != 0 {
        open |= OpenFlags::SQLITE_OPEN_PRIVATE_CACHE;
    }
    let conn = Connection::open_with_flags(path, open)?;
    conn.set_prepared_statement_cache_capacity(64);
    if flags & OPEN_WAL != 0 && flags & OPEN_READONLY == 0 {
        let _: String = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    }
    Ok(conn)
}

fn with_connection<T>(
    shared: &Shared,
    action: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let mut guard = shared
        .lock()
        .map_err(|_| rusqlite::Error::InvalidParameterName("connection lock poisoned".into()))?;
    let Some(connection) = guard.as_mut() else {
        return Err(rusqlite::Error::InvalidParameterName(
            "database is closed".into(),
        ));
    };
    action(connection)
}

fn close_connection(shared: &Shared) -> rusqlite::Result<()> {
    let mut guard = shared
        .lock()
        .map_err(|_| rusqlite::Error::InvalidParameterName("connection lock poisoned".into()))?;
    match guard.take() {
        Some(connection) => connection.close().map_err(|(_, error)| error),
        None => Ok(()),
    }
}

fn error_code_name(code: ErrorCode) -> &'static str {
    match code {
        ErrorCode::InternalMalfunction => "SQLITE_INTERNAL",
        ErrorCode::PermissionDenied => "SQLITE_PERM",
        ErrorCode::OperationAborted => "SQLITE_ABORT",
        ErrorCode::DatabaseBusy => "SQLITE_BUSY",
        ErrorCode::DatabaseLocked => "SQLITE_LOCKED",
        ErrorCode::OutOfMemory => "SQLITE_NOMEM",
        ErrorCode::ReadOnly => "SQLITE_READONLY",
        ErrorCode::OperationInterrupted => "SQLITE_INTERRUPT",
        ErrorCode::SystemIoFailure => "SQLITE_IOERR",
        ErrorCode::DatabaseCorrupt => "SQLITE_CORRUPT",
        ErrorCode::NotFound => "SQLITE_NOTFOUND",
        ErrorCode::DiskFull => "SQLITE_FULL",
        ErrorCode::CannotOpen => "SQLITE_CANTOPEN",
        ErrorCode::FileLockingProtocolFailed => "SQLITE_PROTOCOL",
        ErrorCode::SchemaChanged => "SQLITE_SCHEMA",
        ErrorCode::TooBig => "SQLITE_TOOBIG",
        ErrorCode::ConstraintViolation => "SQLITE_CONSTRAINT",
        ErrorCode::TypeMismatch => "SQLITE_MISMATCH",
        ErrorCode::ApiMisuse => "SQLITE_MISUSE",
        ErrorCode::NoLargeFileSupport => "SQLITE_NOLFS",
        ErrorCode::AuthorizationForStatementDenied => "SQLITE_AUTH",
        ErrorCode::ParameterOutOfRange => "SQLITE_RANGE",
        ErrorCode::NotADatabase => "SQLITE_NOTADB",
        _ => "SQLITE_ERROR",
    }
}
