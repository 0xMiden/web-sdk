// All `#[js_export]` methods must accept arguments by value (not by reference) because
// wasm_bindgen and napi-rs require owned parameters for JS interop. Suppress the lint
// crate-wide rather than annotating every individual function.
#![allow(clippy::needless_pass_by_value)]

extern crate alloc;

#[cfg(all(feature = "browser", feature = "nodejs"))]
compile_error!("Features `browser` and `nodejs` are mutually exclusive. Enable only one.");

#[cfg(not(any(feature = "browser", feature = "nodejs")))]
compile_error!("Either `browser` or `nodejs` feature must be enabled.");

use alloc::sync::Arc;
use core::error::Error;
use core::fmt::Write;

#[cfg(feature = "browser")]
use idxdb_store::IdxdbStore;
use js_export_macro::js_export;
#[cfg(feature = "browser")]
use js_sys::{Function, Object, Reflect};
use miden_client::account::AccountId as NativeAccountId;
use miden_client::assembly::SourceManagerSync;
use miden_client::builder::{ClientBuilder, DEFAULT_GRPC_TIMEOUT_MS};
#[cfg(feature = "nodejs")]
use miden_client::keystore::FilesystemKeyStore;
use miden_client::note_transport::NoteTransportClient;
use miden_client::note_transport::grpc::GrpcNoteTransportClient;
#[cfg(feature = "browser")]
use miden_client::rpc::RpcError;
use miden_client::rpc::{Endpoint, GrpcClient, NodeRpcClient};
use miden_client::store::Store;
use miden_client::testing::mock::MockRpcApi;
use miden_client::testing::note_transport::MockNoteTransportApi;
use miden_client::transaction::{
    BatchBuilderError,
    TransactionExecutorError,
    TransactionProverError,
};
#[cfg(feature = "browser")]
use miden_client::vm::{ExecutionError, OperationError, ProcessorError};
use miden_client::{Client, ClientError, ErrorHint};
use models::code_builder::CodeBuilder;
#[cfg(feature = "nodejs")]
use napi_derive::napi;
#[cfg(feature = "nodejs")]
use platform::maybe_wrap_send;
use platform::{AsyncCell, ClientAuth, JsErr, from_str_err};
use rand::SeedableRng;
use rand::rngs::StdRng;
#[cfg(feature = "browser")]
use tracing::Level;
#[cfg(feature = "browser")]
use tracing_subscriber::layer::SubscriberExt;
#[cfg(feature = "browser")]
use wasm_bindgen::prelude::*;

pub mod account;
pub mod export;
pub mod helpers;
pub mod import;
#[macro_use]
pub(crate) mod miden_array;
pub mod mock;
pub mod models;
pub mod new_account;
pub mod new_transactions;
pub mod note_transport;
pub mod notes;
pub(crate) mod platform;
pub mod pswap;
pub mod rpc_client;
pub mod serialization;
pub mod settings;
pub mod sync;
pub mod tags;
pub mod transactions;
pub mod utils;

#[cfg(feature = "browser")]
pub mod keystore_api;
#[cfg(feature = "browser")]
mod web_keystore;
#[cfg(feature = "browser")]
mod web_keystore_callbacks;
#[cfg(feature = "browser")]
mod web_keystore_db;
#[cfg(feature = "browser")]
pub use web_keystore::WebKeyStore;

// The multi-threaded build is meaningful only for the browser WASM target —
// wasm-bindgen-rayon bootstraps its thread pool over Web Workers, which do
// not exist under the napi Node.js binding (Node-side parallelism comes from
// the native tokio/rayon stack instead).
#[cfg(all(feature = "mt-threads", feature = "nodejs"))]
compile_error!("feature \"mt-threads\" is browser-only and cannot be combined with \"nodejs\"");

// Re-export wasm-bindgen-rayon's `init_thread_pool` ONLY in the multi-threaded
// build. JS callers MUST `await initThreadPool(navigator.hardwareConcurrency)`
// once on the main thread (or inside the worker that owns the WebClient)
// before any transaction proving runs. Without this call the rayon global
// thread pool spawns zero threads on wasm32 and every `par_iter(...)` falls
// through to a sequential loop — i.e. you've shipped multi-threaded WASM
// that runs single-threaded. In the single-threaded build (no `mt-threads`
// feature), wasm-bindgen-rayon isn't a dependency, the prover paths use
// p3-maybe-rayon's sequential fallback, and `initThreadPool` doesn't exist
// to call.
#[cfg(feature = "mt-threads")]
pub use wasm_bindgen_rayon::init_thread_pool;

// MT bring-up diagnostics — gated behind `testing` so they don't ship in
// production WASM bundles. Useful during initial wiring of a new MT host
// or when investigating "why is my MT prove not faster" regressions; not
// needed at runtime by normal consumers. Enable with
// `--features mt-threads,testing` to surface them on the wasm-bindgen API.

/// How many rayon worker threads are visible from THIS WASM instance's view of
/// the global rayon pool. Diagnostic only — the value should equal whatever
/// `initThreadPool(n)` was called with. If it's 1, rayon is in single-threaded
/// fallback (workers never spawned, or spawned in a different WASM instance).
#[cfg(all(feature = "mt-threads", feature = "testing", feature = "browser"))]
#[wasm_bindgen(js_name = "rayonThreadCount")]
pub fn rayon_thread_count() -> usize {
    rayon::current_num_threads()
}

/// Synthetic parallel benchmark: sums 0..n via `par_iter()` on the global
/// rayon pool. Returns elapsed micros. If the pool is actually multi-threaded,
/// large `n` should scale ~linearly with thread count. Diagnostic for
/// confirming whether rayon is dispatching work at all.
//
// `cast_precision_loss` is intentional: this is a synthetic FP-mix workload
// to defeat constant-folding and exercise rayon's dispatch — we don't care
// about precision, only about CPU work being divided across threads.
#[cfg(all(feature = "mt-threads", feature = "testing", feature = "browser"))]
#[wasm_bindgen(js_name = "parallelSumBench")]
#[allow(clippy::cast_precision_loss)]
pub fn parallel_sum_bench(n: u64) -> u64 {
    use rayon::prelude::*;
    // Don't actually need timing on the Rust side — caller times it. We
    // return the sum to defeat the optimizer. Use an FP-mix workload so
    // it's not trivially constant-folded.
    let s: f64 = (0..n).into_par_iter().map(|i| ((i as f64).sqrt() * 1.0001).sin().abs()).sum();
    s.to_bits()
}

/// MT diagnostics: report which rayon threads execute a tiny par_iter when
/// dispatched from a plain synchronous wasm export. `outer` is the calling
/// thread's pool index (-1 = external), `inside` the distinct pool indexes
/// that ran chunks.
#[cfg(all(feature = "mt-threads", feature = "testing", feature = "browser"))]
#[wasm_bindgen(js_name = "mtProbeSync")]
pub fn mt_probe_sync() -> String {
    mt_probe_body()
}

/// Same probe, but exported as an async fn so it runs inside a
/// wasm-bindgen-futures task — mirroring the context `proveTransaction`
/// executes in. Divergence between the two reveals whether the futures
/// context breaks rayon dispatch.
#[cfg(all(feature = "mt-threads", feature = "testing", feature = "browser"))]
#[wasm_bindgen(js_name = "mtProbeAsync")]
pub async fn mt_probe_async() -> String {
    mt_probe_body()
}

#[cfg(all(feature = "mt-threads", feature = "testing", feature = "browser"))]
fn mt_probe_body() -> String {
    use rayon::prelude::*;
    let outer = rayon::current_thread_index().map_or(-1, |i| i as i32);
    let inside: std::collections::BTreeSet<i32> = (0..100_000)
        .into_par_iter()
        .map(|i| {
            // Enough per-item work that rayon actually splits.
            let _ = core::hint::black_box((i as f64).sqrt().sin());
            rayon::current_thread_index().map_or(-1, |i| i as i32)
        })
        .collect();
    format!("outer={outer} inside={inside:?}")
}

/// Single-threaded version of `parallel_sum_bench` for direct comparison.
/// Same workload, plain `iter()` — bypasses rayon entirely. Needs to live
/// on the WASM side rather than be reimplemented in JS so the workload is
/// bit-for-bit identical to `parallel_sum_bench` (same libm, same FP
/// determinism, same constant-folding resistance).
#[cfg(all(feature = "testing", feature = "browser"))]
#[wasm_bindgen(js_name = "sequentialSumBench")]
#[allow(clippy::cast_precision_loss)]
pub fn sequential_sum_bench(n: u64) -> u64 {
    let s: f64 = (0..n).map(|i| ((i as f64).sqrt() * 1.0001).sin().abs()).sum();
    s.to_bits()
}

#[cfg(feature = "browser")]
const BASE_STORE_NAME: &str = "MidenClientDB";

/// The node endpoint a browser client connects to: `node_url`, else testnet.
#[cfg(feature = "browser")]
fn node_endpoint(node_url: Option<String>) -> Result<Endpoint, JsValue> {
    node_url.map_or(Ok(Endpoint::testnet()), |url| {
        Endpoint::try_from(url.as_str()).map_err(|_| from_str_err("Invalid node URL"))
    })
}

/// The name of the store a browser client opens: `store_name`, else
/// `MidenClientDB_{network_id}` of the endpoint.
#[cfg(feature = "browser")]
fn store_name_for(endpoint: &Endpoint, store_name: Option<String>) -> String {
    store_name.unwrap_or_else(|| format!("{}_{}", BASE_STORE_NAME, endpoint.to_network_id()))
}

/// Returns the name of the `IndexedDB` store `createClient` and `createClientWithExternalKeystore`
/// open for these arguments: `store_name` when given, else `MidenClientDB_{network_id}`, where
/// `network_id` is derived from `node_url` (testnet when `None`).
///
/// The JS client keys its store lock by this name, so every client on one store takes one lock
/// whichever way it named the store.
///
/// # Errors
/// Fails with "Invalid node URL" when `node_url` is not a valid endpoint, as client creation does.
#[cfg(feature = "browser")]
#[wasm_bindgen(js_name = "resolveStoreName")]
pub fn resolve_store_name(
    node_url: Option<String>,
    store_name: Option<String>,
) -> Result<String, JsValue> {
    Ok(store_name_for(&node_endpoint(node_url)?, store_name))
}

/// Initializes the `tracing` subscriber that routes Rust log output to the
/// browser console via `console.log` / `console.warn` / `console.error`.
///
/// `log_level` must be one of `"error"`, `"warn"`, `"info"`, `"debug"`,
/// `"trace"`, `"off"`, or `"none"` (no logging). Unknown values are treated
/// as "off".
///
/// This is a **per-thread global** — call it once on the main thread and, if
/// you use a Web Worker, once inside the worker. Subsequent calls on the same
/// thread are harmless no-ops.
#[cfg(feature = "browser")]
#[wasm_bindgen(js_name = "setupLogging")]
pub fn setup_logging(log_level: &str) {
    let level = match log_level.to_lowercase().as_str() {
        "error" => Some(Level::ERROR),
        "warn" => Some(Level::WARN),
        "info" => Some(Level::INFO),
        "debug" => Some(Level::DEBUG),
        "trace" => Some(Level::TRACE),
        _ => None,
    };

    if let Some(level) = level {
        let config = tracing_wasm::WASMLayerConfigBuilder::new().set_max_level(level).build();
        // `set_as_global_default_with_config` panics on double-init, so replicate
        // its logic with `set_global_default` which returns a `Result` instead.
        let _ = tracing::subscriber::set_global_default(
            tracing_subscriber::registry().with(tracing_wasm::WASMLayer::new(config)),
        );
    }
}

#[js_export]
pub struct WebClient {
    inner: AsyncCell<Option<Client<ClientAuth>>>,
    /// Read-only `Client` handle sharing `store`, `rpc_api`, `authenticator`, and
    /// `note_transport_api` with `inner`. Stored outside `inner` so safe local reads can query
    /// committed state concurrently while sync or proving holds `inner`.
    read_client: std::sync::RwLock<Option<Arc<Client<ClientAuth>>>>,
    /// Source manager cloned when building `CodeBuilder` instances. Stored outside `inner` so
    /// `createCodeBuilder()` does not wait behind sync or proving.
    source_manager: std::sync::RwLock<Option<Arc<dyn SourceManagerSync>>>,
    /// Fee faucet the caller declared at creation, or the mock chain's own. Used as a fallback by
    /// `feeFaucetId()` when the store lacks the protocol configuration for the block at the sync
    /// height.
    fee_faucet: std::sync::RwLock<Option<NativeAccountId>>,
    mock_rpc_api: AsyncCell<Option<Arc<MockRpcApi>>>,
    mock_note_transport_api: AsyncCell<Option<Arc<MockNoteTransportApi>>>,
    /// Node endpoint the client was created against, kept outside `inner` so `endpoint()` can
    /// answer synchronously without borrowing the client. `None` until creation succeeds, and for
    /// a mock client, which talks to no node.
    endpoint: std::sync::RwLock<Option<String>>,
}

// SAFETY: napi-rs with `tokio_rt` uses a multi-threaded tokio runtime, so async napi
// functions run on worker threads. This is sound because the concrete types behind
// trait objects (`SqliteStore`, `GrpcClient`, `FilesystemKeyStore`) are all Send + Sync
// — only the `dyn Trait` bounds lack Send. All mutable state is behind `AsyncCell`
// (tokio::sync::Mutex) or `std::sync::RwLock`, which synchronize access.
#[cfg(feature = "nodejs")]
unsafe impl Send for WebClient {}
#[cfg(feature = "nodejs")]
unsafe impl Sync for WebClient {}

// Prevent deadpool's Drop from panicking on Node.js process exit.
// When napi's Tokio runtime shuts down, the SQLite connection pool tries to
// spawn_blocking during Drop, but the runtime is already gone. This causes a
// panic-in-panic (SIGABRT).
//
// We only leak when the runtime is already gone (process shutdown). During
// normal operation, the regular Drop chain runs so resources are released.
#[cfg(feature = "nodejs")]
impl Drop for WebClient {
    fn drop(&mut self) {
        if tokio::runtime::Handle::try_current().is_err() {
            let inner = std::mem::replace(&mut self.inner, AsyncCell::new(None));
            std::mem::forget(inner);
            if let Ok(mut guard) = self.read_client.write()
                && let Some(read_client) = guard.take()
            {
                std::mem::forget(read_client);
            }
        }
    }
}

impl Default for WebClient {
    fn default() -> Self {
        Self::new()
    }
}

// Common methods shared between browser and Node.js
#[js_export]
impl WebClient {
    #[js_export(constructor)]
    pub fn new() -> Self {
        #[cfg(feature = "browser")]
        console_error_panic_hook::set_once();

        WebClient {
            inner: AsyncCell::new(None),
            read_client: std::sync::RwLock::new(None),
            source_manager: std::sync::RwLock::new(None),
            fee_faucet: std::sync::RwLock::new(None),
            mock_rpc_api: AsyncCell::new(None),
            mock_note_transport_api: AsyncCell::new(None),
            endpoint: std::sync::RwLock::new(None),
        }
    }

    /// Returns the faucet of the chain's fee asset.
    ///
    /// Before 0.17 any block header carried it, so a consumer could discover the chain's native
    /// asset by reading one. The header no longer does: the fee asset lives in the protocol
    /// configuration. Creating the client stores the configuration the genesis block commits to,
    /// and syncs store the one later blocks commit to, so this reports the faucet named by the
    /// configuration the block at the sync height commits to. Only when the store has no
    /// configuration for that block does this fall back to the `feeFaucetId` the client was
    /// created with, or, for a mock client, the mock chain's own, and fail when neither is set.
    #[js_export(js_name = "feeFaucetId")]
    pub async fn fee_faucet_id(&self) -> Result<models::account_id::AccountId, JsErr> {
        self.known_fee_faucet_id().await?.ok_or_else(|| {
            from_str_err(
                "the chain's fee faucet is not known yet: sync the client so it receives the \
                 protocol configuration from the node, or pass `feeFaucetId` when creating it",
            )
        })
    }

    /// Returns the protocol configuration of the connected network: its fee asset and the
    /// commitment that block headers carry for it.
    ///
    /// Creating the client stores the configuration the genesis block commits to, and syncs store
    /// the one later blocks commit to, so this reports the configuration of the block at the sync
    /// height from creation on. It rejects only when the store has no configuration for that
    /// block.
    #[js_export(js_name = "protocolConfig")]
    pub async fn protocol_config(&self) -> Result<models::protocol_config::ProtocolConfig, JsErr> {
        let config = self.synced_protocol_config().await?;
        config.map(Into::into).ok_or_else(|| {
            from_str_err(
                "the network's protocol configuration is not known yet: sync the client so it \
                 receives the configuration from the node",
            )
        })
    }

    /// Returns the identifier of the underlying store (e.g. `IndexedDB` database name, file path).
    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    #[js_export(js_name = "storeIdentifier")]
    pub async fn store_identifier(&self) -> Result<String, JsErr> {
        let client = self.get_read_client()?;
        Ok(client.store_identifier().to_string())
    }

    /// Returns the URL of the node this client was created against, for example
    /// `https://rpc.devnet.miden.io`. A client created without a node URL reports the testnet
    /// endpoint it defaulted to. Returns `undefined` before the client is created and for a mock
    /// client, which talks to no node.
    ///
    /// Synchronous: the value is stored at creation, so reading it never waits on an in-flight
    /// call.
    #[js_export(js_name = "endpoint")]
    pub fn endpoint(&self) -> Option<String> {
        self.endpoint.read().unwrap_or_else(std::sync::PoisonError::into_inner).clone()
    }

    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    #[js_export(js_name = "createCodeBuilder")]
    pub async fn create_code_builder(&self) -> Result<CodeBuilder, JsErr> {
        let source_manager = self
            .source_manager
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| {
                from_str_err("client was not initialized before instancing CodeBuilder")
            })?;
        Ok(CodeBuilder::from_source_manager(source_manager))
    }
}

// Internal helpers
impl WebClient {
    pub(crate) async fn get_mut_inner(
        &self,
    ) -> impl core::ops::DerefMut<Target = Option<Client<ClientAuth>>> + '_ {
        self.inner.lock().await
    }

    pub(crate) fn get_read_client(&self) -> Result<Arc<Client<ClientAuth>>, JsErr> {
        self.read_client
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
            .ok_or_else(|| from_str_err("Client not initialized"))
    }

    #[allow(unknown_lints, clippy::unused_async, clippy::unused_async_trait_impl)]
    pub(crate) async fn get_keystore(&self) -> Result<Arc<ClientAuth>, JsErr> {
        self.get_read_client()?
            .authenticator()
            .cloned()
            .ok_or_else(|| from_str_err("Client not initialized"))
    }
}

async fn build_client(
    rpc_client: Arc<dyn NodeRpcClient>,
    store: Arc<dyn Store>,
    keystore: Arc<ClientAuth>,
    rng: StdRng,
    note_transport_client: Option<Arc<dyn NoteTransportClient>>,
) -> Result<Client<ClientAuth>, JsErr> {
    let mut builder = ClientBuilder::new()
        .rpc(rpc_client)
        .rng(Box::new(rng))
        .store(store)
        .authenticator(keystore);

    if let Some(transport) = note_transport_client {
        builder = builder.note_transport(transport);
    }

    builder
        .build()
        .await
        .map_err(|err| js_error_with_context(err, "Failed to create client"))
}

// Browser-specific client creation
#[cfg(feature = "browser")]
#[wasm_bindgen]
impl WebClient {
    /// Returns a `WebKeystoreApi` handle for managing secret keys.
    ///
    /// The returned object can be used from JavaScript as `client.keystore`.
    #[wasm_bindgen(getter)]
    pub fn keystore(&self) -> Result<keystore_api::WebKeystoreApi, JsValue> {
        let client = self.get_read_client()?;
        let ks = client
            .authenticator()
            .cloned()
            .ok_or_else(|| from_str_err("Client not initialized"))?;
        Ok(keystore_api::WebKeystoreApi::new(ks))
    }

    /// Returns the latest raw sign callback rejection or readable external `getKey` failure.
    /// Returns `null` after a successful sign or `getKey` callback,
    /// or when `executeTransaction` starts.
    ///
    /// With `useWorker: false`, callers can recover structured sign error metadata such as
    /// `reason: 'locked'`. Failed `getKey` lookups return a string, since the native public-key
    /// lookup cannot propagate errors directly. Transaction errors include any missing readable
    /// callback detail on both the direct and worker paths.
    ///
    /// # Usage (TS)
    /// ```ts
    /// try {
    ///   await client.submitNewTransaction(acc, req);
    /// } catch (e) {
    ///   const authErr = client.lastAuthError();
    ///   if (authErr && authErr.reason === 'locked') {
    ///     // wait for unlock, then retry
    ///   }
    /// }
    /// ```
    #[wasm_bindgen(js_name = "lastAuthError")]
    pub fn last_auth_error(&self) -> JsValue {
        match self.get_read_client().ok().and_then(|c| c.authenticator().cloned()) {
            Some(keystore) => keystore.last_auth_error(),
            None => JsValue::NULL,
        }
    }

    /// Creates a new `WebClient` instance with the specified configuration.
    ///
    /// # Arguments
    /// * `node_url`: The URL of the node RPC endpoint. If `None`, defaults to the testnet endpoint.
    /// * `node_note_transport_url`: Optional URL of the note transport service.
    /// * `seed`: Optional 32-byte seed for the client's RNG. Despite the name it is not scoped to
    ///   account initialization — it seeds every random value the client draws, including
    ///   output-note serial numbers and the fee conversion info salt, so passing one makes those
    ///   reproducible too. Any other length is rejected.
    /// * `store_name`: Optional name for the web store. If `None`, the store name defaults to
    ///   `MidenClientDB_{network_id}`, where `network_id` is derived from the `node_url`.
    ///   Explicitly setting this allows for creating multiple isolated clients.
    /// * `fee_faucet_id`: Deprecated. Optional fee faucet of the chain, as a bech32 address or a
    ///   hex account ID. Creating the client stores the chain's protocol configuration, which names
    ///   the fee faucet, so `feeFaucetId()` reports the chain's own and execution does not need it.
    /// * `note_transport_max_retries`: Optional retries of a private note send after a transient
    ///   transport failure. `None` keeps the transport's default.
    /// * `note_transport_retry_interval_ms`: Optional delay before the first such retry, doubling
    ///   for each later one. `None` keeps the transport's default.
    #[wasm_bindgen(js_name = "createClient")]
    #[allow(clippy::too_many_arguments)]
    pub async fn create_client(
        &self,
        node_url: Option<String>,
        node_note_transport_url: Option<String>,
        seed: Option<Vec<u8>>,
        store_name: Option<String>,
        fee_faucet_id: Option<String>,
        note_transport_max_retries: Option<u32>,
        note_transport_retry_interval_ms: Option<u32>,
        storage_options: Option<JsValue>,
    ) -> Result<JsValue, JsValue> {
        let endpoint = node_endpoint(node_url)?;

        let web_rpc_client = Arc::new(GrpcClient::new(&endpoint, DEFAULT_GRPC_TIMEOUT_MS));

        let note_transport_client = node_note_transport_url.map(|url| {
            build_note_transport_client(
                url,
                note_transport_max_retries,
                note_transport_retry_interval_ms,
            )
        });

        let store_name = store_name_for(&endpoint, store_name);

        let mut rng = create_rng(seed)?;
        let store: Arc<dyn Store> = Arc::new(
            IdxdbStore::new_with_options(store_name.clone(), storage_options)
                .await
                .map_err(|err| idxdb_store_init_error(&err))?,
        );
        let keystore = WebKeyStore::new_with_callbacks(
            StdRng::from_rng(&mut rng),
            store_name.clone(),
            None,
            None,
            None,
        );

        let fee_faucet = fee_faucet_id.map(|id| parse_fee_faucet_id(&id)).transpose()?;

        self.setup_client(
            web_rpc_client,
            Some(endpoint.to_string()),
            store,
            keystore,
            rng,
            note_transport_client,
            fee_faucet,
            None,
        )
        .await?;

        Ok(JsValue::from_str("Client created successfully"))
    }

    /// Creates a new `WebClient` instance with external keystore callbacks.
    ///
    /// # Arguments
    /// * `node_url`: The URL of the node RPC endpoint. If `None`, defaults to the testnet endpoint.
    /// * `node_note_transport_url`: Optional URL of the note transport service.
    /// * `seed`: Optional 32-byte seed for the client's RNG. Despite the name it is not scoped to
    ///   account initialization — it seeds every random value the client draws, including
    ///   output-note serial numbers and the fee conversion info salt, so passing one makes those
    ///   reproducible too. Any other length is rejected.
    /// * `store_name`: Optional name for the web store. If `None`, the store name defaults to
    ///   `MidenClientDB_{network_id}`, where `network_id` is derived from the `node_url`.
    ///   Explicitly setting this allows for creating multiple isolated clients.
    /// * `fee_faucet_id`: Deprecated. Optional fee faucet of the chain, as a bech32 address or a
    ///   hex account ID. Creating the client stores the chain's protocol configuration, which names
    ///   the fee faucet, so `feeFaucetId()` reports the chain's own and execution does not need it.
    /// * `get_key_cb`: Callback to retrieve the secret key bytes for a given public key.
    /// * `insert_key_cb`: Callback to persist a secret key.
    /// * `sign_cb`: Callback to produce serialized signature bytes for the provided inputs.
    /// * `note_transport_max_retries`: Optional retries of a private note send after a transient
    ///   transport failure. `None` keeps the transport's default.
    /// * `note_transport_retry_interval_ms`: Optional delay before the first such retry, doubling
    ///   for each later one. `None` keeps the transport's default.
    #[wasm_bindgen(js_name = "createClientWithExternalKeystore")]
    #[allow(clippy::too_many_arguments)]
    pub async fn create_client_with_external_keystore(
        &self,
        node_url: Option<String>,
        node_note_transport_url: Option<String>,
        seed: Option<Vec<u8>>,
        store_name: Option<String>,
        fee_faucet_id: Option<String>,
        get_key_cb: Option<Function>,
        insert_key_cb: Option<Function>,
        sign_cb: Option<Function>,
        note_transport_max_retries: Option<u32>,
        note_transport_retry_interval_ms: Option<u32>,
        storage_options: Option<JsValue>,
    ) -> Result<JsValue, JsValue> {
        let endpoint = node_endpoint(node_url)?;

        let web_rpc_client = Arc::new(GrpcClient::new(&endpoint, DEFAULT_GRPC_TIMEOUT_MS));

        let note_transport_client = node_note_transport_url.map(|url| {
            build_note_transport_client(
                url,
                note_transport_max_retries,
                note_transport_retry_interval_ms,
            )
        });

        let store_name = store_name_for(&endpoint, store_name);

        let mut rng = create_rng(seed)?;
        let store: Arc<dyn Store> = Arc::new(
            IdxdbStore::new_with_options(store_name.clone(), storage_options)
                .await
                .map_err(|err| idxdb_store_init_error(&err))?,
        );
        let keystore = WebKeyStore::new_with_callbacks(
            StdRng::from_rng(&mut rng),
            store_name,
            get_key_cb,
            insert_key_cb,
            sign_cb,
        );

        let fee_faucet = fee_faucet_id.map(|id| parse_fee_faucet_id(&id)).transpose()?;

        self.setup_client(
            web_rpc_client,
            Some(endpoint.to_string()),
            store,
            keystore,
            rng,
            note_transport_client,
            fee_faucet,
            None,
        )
        .await?;

        Ok(JsValue::from_str("Client created successfully"))
    }

    #[allow(clippy::too_many_arguments)]
    async fn setup_client(
        &self,
        rpc_client: Arc<dyn NodeRpcClient>,
        endpoint: Option<String>,
        store: Arc<dyn Store>,
        keystore: WebKeyStore<StdRng>,
        rng: StdRng,
        note_transport_client: Option<Arc<dyn NoteTransportClient>>,
        fee_faucet: Option<NativeAccountId>,
        mock_handles: Option<(Arc<MockRpcApi>, Arc<MockNoteTransportApi>)>,
    ) -> Result<(), JsValue> {
        let keystore = Arc::new(keystore);
        let mut client = build_client(
            rpc_client.clone(),
            store.clone(),
            keystore.clone(),
            rng,
            note_transport_client.clone(),
        )
        .await?;

        client
            .ensure_genesis_in_place()
            .await
            .map_err(|err| js_error_with_context(err, "Failed to ensure genesis in place"))?;

        let read_client = Arc::new(
            build_client(
                rpc_client,
                store,
                keystore,
                StdRng::from_seed([0u8; 32]),
                note_transport_client,
            )
            .await?,
        );
        let source_manager = client.code_builder().source_manager().clone();

        let (mock_rpc_api, mock_note_transport_api) = match mock_handles {
            Some((rpc, transport)) => (Some(rpc), Some(transport)),
            None => (None, None),
        };
        // Published together with `inner`, so a creation that fails leaves none of them set: the
        // accessors report the faucet, endpoint, and mock handles of the client that exists.
        *self.fee_faucet.write().unwrap_or_else(std::sync::PoisonError::into_inner) = fee_faucet;
        *self.endpoint.write().unwrap_or_else(std::sync::PoisonError::into_inner) = endpoint;
        *self.source_manager.write().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(source_manager);
        *self.read_client.write().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(read_client);
        *self.mock_rpc_api.lock().await = mock_rpc_api;
        *self.mock_note_transport_api.lock().await = mock_note_transport_api;
        *self.inner.lock().await = Some(client);

        Ok(())
    }
}

// Node.js-specific client creation
#[cfg(feature = "nodejs")]
#[napi]
impl WebClient {
    /// Creates a new `WebClient` instance with the specified configuration.
    ///
    /// # Arguments
    /// * `node_url`: The URL of the node RPC endpoint. If `None`, defaults to the testnet endpoint.
    /// * `node_note_transport_url`: Optional URL of the note transport service.
    /// * `seed`: Optional 32-byte seed for the client's RNG. Despite the name it is not scoped to
    ///   account initialization — it seeds every random value the client draws, including
    ///   output-note serial numbers and the fee conversion info salt, so passing one makes those
    ///   reproducible too. Any other length is rejected.
    /// * `db_path`: Path to the SQLite database file.
    /// * `keystore_path`: Path to the directory for storing keys.
    /// * `fee_faucet_id`: Deprecated. Optional fee faucet of the chain, as a bech32 address or a
    ///   hex account ID. Creating the client stores the chain's protocol configuration, which names
    ///   the fee faucet, so `feeFaucetId()` reports the chain's own and execution does not need it.
    /// * `note_transport_max_retries`: Optional retries of a private note send after a transient
    ///   transport failure. `None` keeps the transport's default.
    /// * `note_transport_retry_interval_ms`: Optional delay before the first such retry, doubling
    ///   for each later one. `None` keeps the transport's default.
    #[napi(js_name = "createClient")]
    #[allow(clippy::too_many_arguments)]
    pub async fn create_client(
        &self,
        node_url: Option<String>,
        node_note_transport_url: Option<String>,
        seed: Option<Vec<u8>>,
        db_path: String,
        keystore_path: String,
        fee_faucet_id: Option<String>,
        note_transport_max_retries: Option<u32>,
        note_transport_retry_interval_ms: Option<u32>,
    ) -> Result<String, JsErr> {
        let endpoint = node_url.map_or(Ok(Endpoint::testnet()), |url| {
            Endpoint::try_from(url.as_str()).map_err(|_| from_str_err("Invalid node URL"))
        })?;

        let rpc_client = Arc::new(GrpcClient::new(&endpoint, DEFAULT_GRPC_TIMEOUT_MS));

        let note_transport_client = node_note_transport_url.map(|url| {
            build_note_transport_client(
                url,
                note_transport_max_retries,
                note_transport_retry_interval_ms,
            )
        });

        let rng = create_rng(seed)?;
        let fee_faucet = fee_faucet_id.map(|id| parse_fee_faucet_id(&id)).transpose()?;

        self.release_store_at(&db_path).await;
        let store: Arc<dyn Store> = Arc::new(
            miden_client_sqlite_store::SqliteStore::new(db_path.into())
                .await
                .map_err(|e| from_str_err(&format!("Failed to initialize SqliteStore: {e}")))?,
        );

        let keystore = FilesystemKeyStore::new(keystore_path.into())
            .map_err(|e| from_str_err(&format!("Failed to initialize keystore: {e}")))?;

        self.setup_client(
            rpc_client,
            Some(endpoint.to_string()),
            store,
            keystore,
            rng,
            note_transport_client,
            fee_faucet,
            None,
        )
        .await?;

        Ok("Client created successfully".to_string())
    }

    /// Drops the client this `WebClient` holds when that client has the store at `db_path` open.
    ///
    /// A SQLite store keeps a lock on its file for as long as it lives, so the client that a new
    /// one replaces has to let go of the store before the same file can be opened again. A client
    /// on another store is kept, and stays in place when creating the new one fails.
    ///
    /// A client on the same store is dropped before the new one exists. If creating the new one
    /// then fails, for example on a schema error or an unreachable node, this `WebClient` holds
    /// no client until a later create call succeeds.
    pub(crate) async fn release_store_at(&self, db_path: &str) {
        use std::path::Path;

        let same_file = |open: &str| {
            let (open, requested) = (Path::new(open), Path::new(db_path));
            open == requested
                || matches!(
                    (open.canonicalize(), requested.canonicalize()),
                    (Ok(open), Ok(requested)) if open == requested
                )
        };
        let mut inner = self.inner.lock().await;
        let holds_store = inner.as_ref().is_some_and(|client| same_file(client.store_identifier()));
        if !holds_store {
            return;
        }

        // Clear every handle that refers to the dropped client so a failed reopen leaves no
        // partial client state.
        *self.read_client.write().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        *self.source_manager.write().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        *self.fee_faucet.write().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        *self.endpoint.write().unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        inner.take();
        drop(inner);
        *self.mock_rpc_api.lock().await = None;
        *self.mock_note_transport_api.lock().await = None;
    }

    #[allow(clippy::too_many_arguments)]
    async fn setup_client(
        &self,
        rpc_client: Arc<dyn NodeRpcClient>,
        endpoint: Option<String>,
        store: Arc<dyn Store>,
        keystore: FilesystemKeyStore,
        rng: StdRng,
        note_transport_client: Option<Arc<dyn NoteTransportClient>>,
        fee_faucet: Option<NativeAccountId>,
        mock_handles: Option<(Arc<MockRpcApi>, Arc<MockNoteTransportApi>)>,
    ) -> Result<(), JsErr> {
        let (client, read_client) = maybe_wrap_send(async move {
            let keystore = Arc::new(keystore);
            let mut client = build_client(
                rpc_client.clone(),
                store.clone(),
                keystore.clone(),
                rng,
                note_transport_client.clone(),
            )
            .await?;

            client
                .ensure_genesis_in_place()
                .await
                .map_err(|err| js_error_with_context(err, "Failed to ensure genesis in place"))?;

            let read_client = Arc::new(
                build_client(
                    rpc_client,
                    store,
                    keystore,
                    StdRng::from_seed([0u8; 32]),
                    note_transport_client,
                )
                .await?,
            );

            Ok::<_, JsErr>((client, read_client))
        })
        .await?;

        let source_manager = client.code_builder().source_manager().clone();
        let (mock_rpc_api, mock_note_transport_api) = match mock_handles {
            Some((rpc, transport)) => (Some(rpc), Some(transport)),
            None => (None, None),
        };

        *self.fee_faucet.write().unwrap_or_else(std::sync::PoisonError::into_inner) = fee_faucet;
        *self.endpoint.write().unwrap_or_else(std::sync::PoisonError::into_inner) = endpoint;
        *self.source_manager.write().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(source_manager);
        *self.read_client.write().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(read_client);
        *self.mock_rpc_api.lock().await = mock_rpc_api;
        *self.mock_note_transport_api.lock().await = mock_note_transport_api;
        *self.inner.lock().await = Some(client);

        Ok(())
    }
}

// NOTE TRANSPORT
// ================================================================================================

/// Builds the note transport client every create path uses, so their retry policy cannot diverge.
/// A `None` keeps the transport's own default for that setting. The JS wrappers bound both values
/// before they get here: wasm-bindgen wraps an out-of-range number into a `u32` silently.
fn build_note_transport_client(
    url: String,
    max_retries: Option<u32>,
    retry_interval_ms: Option<u32>,
) -> Arc<dyn NoteTransportClient> {
    let mut client = GrpcNoteTransportClient::new(url, DEFAULT_GRPC_TIMEOUT_MS);
    if let Some(max_retries) = max_retries {
        client = client.with_max_retries(max_retries);
    }
    if let Some(retry_interval_ms) = retry_interval_ms {
        client = client.with_retry_interval_ms(u64::from(retry_interval_ms));
    }
    Arc::new(client)
}

// FEE FAUCET
// ================================================================================================

/// Reads a fee faucet written either as a bech32 address or as a hex account ID, the two spellings
/// the rest of the JS surface accepts for an account.
fn parse_fee_faucet_id(id: &str) -> Result<NativeAccountId, JsErr> {
    if let Ok(account_id) = models::account_id::AccountId::from_bech32(id.to_string()) {
        return Ok((&account_id).into());
    }

    models::account_id::AccountId::from_hex(id.to_string())
        .map(|account_id| (&account_id).into())
        .map_err(|_| {
            from_str_err(&format!(
                "`{id}` is not a fee faucet: expected a bech32 address or a hex account ID"
            ))
        })
}

pub(crate) fn create_rng(seed: Option<Vec<u8>>) -> Result<StdRng, JsErr> {
    match seed {
        Some(seed_bytes) => {
            let seed_array: [u8; 32] = seed_bytes
                .try_into()
                .map_err(|_| from_str_err("Seed must be exactly 32 bytes"))?;
            Ok(StdRng::from_seed(seed_array))
        },
        None => Ok(StdRng::from_rng(&mut rand::rng())),
    }
}

// ERROR HANDLING HELPERS
// ================================================================================================

/// The error a client constructor reports when the browser store fails to open, carrying the
/// store's own reason, such as a store written by a newer client.
#[cfg(feature = "browser")]
pub(crate) fn idxdb_store_init_error(err: &JsValue) -> JsErr {
    let cause = idxdb_store::js_error_message(err);
    from_str_err(&format!("Failed to initialize IdxdbStore: {cause}"))
}

pub(crate) fn js_error_with_context<T>(err: T, context: &str) -> JsErr
where
    T: Error + 'static,
{
    build_js_error(err, context, None)
}

/// Like [`js_error_with_context`], for a failure that can only follow an accepted submit: the
/// error always carries [`APPLY_AFTER_SUBMIT_FAILED`], so callers know not to resubmit.
pub(crate) fn js_post_submit_error<T>(err: T, context: &str) -> JsErr
where
    T: Error + 'static,
{
    build_js_error(err, context, Some(APPLY_AFTER_SUBMIT_FAILED))
}

/// Like [`js_error_with_context`], for a MASM assembly or linking failure: the error always
/// carries [`MASM_COMPILE_FAILED`], because the compiler's own error type carries no `ClientError`
/// variant to map from.
pub(crate) fn js_compile_error<T>(err: T, context: &str) -> JsErr
where
    T: Error + 'static,
{
    build_js_error(err, context, Some(MASM_COMPILE_FAILED))
}

fn build_js_error<T>(err: T, context: &str, forced_code: Option<&'static str>) -> JsErr
where
    T: Error + 'static,
{
    let error_message = build_error_chain(context, &err);
    let help = hint_from_error(&err);

    #[cfg(feature = "browser")]
    {
        let js_error: JsValue = JsError::new(&error_message).into();
        if let Some(help) = help {
            let _ = Reflect::set(&js_error, &JsValue::from_str("help"), &JsValue::from_str(&help));
        }
        // Stable, machine-readable code for the ClientError variants JS callers
        // branch on, so they don't have to match the (changeable) message text.
        // The worker shim's serializeError forwards both `code` and `help`.
        if let Some(code) = forced_code.or_else(|| code_from_error(&err)) {
            let _ = Reflect::set(&js_error, &JsValue::from_str("code"), &JsValue::from_str(code));
        }
        if let Some(masm) = masm_diagnostic(&err) {
            let _ = Reflect::set(&js_error, &JsValue::from_str("masm"), &masm);
        }
        js_error
    }

    #[cfg(feature = "nodejs")]
    {
        let message = match help {
            Some(help) => format!("{error_message} [help: {help}]"),
            None => error_message,
        };
        // napi cannot attach a `code`, so the post-submit / outcome-unknown codes
        // prefix the message (the `from_str_err_with_code` shape).
        match forced_code
            .or_else(|| post_submit_code(&err))
            .or_else(|| batch_outcome_unknown_code(&err))
            .or_else(|| execution_failed_code(&err))
        {
            Some(code) => napi::Error::from_reason(format!("{code}: {message}")),
            None => napi::Error::from_reason(message),
        }
    }
}

#[cfg(feature = "browser")]
fn masm_diagnostic(mut source: &(dyn Error + 'static)) -> Option<Object> {
    let execution = loop {
        if let Some(execution) = source.downcast_ref::<ExecutionError>() {
            break execution;
        }
        // The executor prints this payload as a diagnostic and omits it from Error::source.
        if let Some(TransactionExecutorError::TransactionProgramExecutionFailed(execution)) =
            source.downcast_ref::<TransactionExecutorError>()
        {
            break execution;
        }
        source = source.source()?;
    };
    let ProcessorError::Operation(err) = execution.kind() else {
        return None;
    };
    let (OperationError::FailedAssertion { err_code, err_msg }
    | OperationError::U32AssertionFailed { err_code, err_msg, .. }) = err
    else {
        return None;
    };

    let diagnostic = Object::new();
    let code = JsValue::from_str(&err_code.as_canonical_u64().to_string());
    let _ = Reflect::set(&diagnostic, &JsValue::from_str("errorCode"), &code);
    if let Some(message) = err_msg {
        let _ = Reflect::set(
            &diagnostic,
            &JsValue::from_str("assertionMessage"),
            &JsValue::from_str(message),
        );
    }

    if let Some(label) = execution.source_span()
        && let Some(file) = execution.source_file()
    {
        let start = label.start().to_u32();
        let end = label.end().to_u32();
        if !label.source_id().is_unknown()
            && label.source_id() == file.id()
            && !file.uri().as_str().trim().is_empty()
            && start < end
            && file.as_str().get(start as usize..end as usize).is_some()
        {
            let span = Object::new();
            let _ = Reflect::set(&span, &JsValue::from_str("start"), &JsValue::from(start));
            let _ = Reflect::set(&span, &JsValue::from_str("end"), &JsValue::from(end));
            let _ = Reflect::set(&diagnostic, &JsValue::from_str("span"), &span);
            let _ = Reflect::set(
                &diagnostic,
                &JsValue::from_str("file"),
                &JsValue::from_str(file.uri().as_str()),
            );
        }
    }
    Some(diagnostic)
}

/// Walks the error chain and builds a `context: err1: err2: ...` message.
fn build_error_chain(context: &str, err: &(dyn Error + 'static)) -> String {
    let mut msg = context.to_string();
    let mut source = Some(err);
    while let Some(e) = source {
        write!(msg, ": {e}").expect("writing to string should always succeed");
        source = e.source();
    }
    msg
}

fn hint_from_error(err: &(dyn Error + 'static)) -> Option<String> {
    if err.is::<TransactionProverError>() {
        return Some(
            "Check the transaction prover configuration. For a remote prover, verify the endpoint is reachable."
                .to_string(),
        );
    }
    if let Some(client_error) = err.downcast_ref::<ClientError>() {
        return Option::<ErrorHint>::from(client_error).map(ErrorHint::into_help_message);
    }

    err.source().and_then(hint_from_error)
}

/// Code for a failure that follows a transaction or batch the node already accepted. The resource
/// API raises the same string from `transactions.js`; wallets must not resubmit on it.
pub(crate) const APPLY_AFTER_SUBMIT_FAILED: &str = "ApplyTransactionAfterSubmitFailed";

/// Code for a batch submission whose outcome the node never confirmed. Both browser and Node.js
/// surfaces (`wrapClient`) attach `code`, `submission`, and `transactionIds` to the thrown JS
/// error; callers must retry with `retryProvenBatch` and must not re-prove.
pub(crate) const BATCH_SUBMISSION_OUTCOME_UNKNOWN: &str = "BATCH_SUBMISSION_OUTCOME_UNKNOWN";

/// [`APPLY_AFTER_SUBMIT_FAILED`] for the typed variants that report an accepted submission whose
/// local store update failed. Uncertain outcomes (`BatchSubmissionOutcomeUnknown`) are not
/// accepted submissions and map to `None`.
fn post_submit_code(err: &(dyn Error + 'static)) -> Option<&'static str> {
    if let Some(client_error) = err.downcast_ref::<ClientError>() {
        return match client_error {
            ClientError::ApplyTransactionAfterSubmitFailed { .. }
            | ClientError::BatchBuilder(
                BatchBuilderError::BatchSubmittedButApplyFailed { .. }
                | BatchBuilderError::BatchSubmittedButUpdateBuildFailed { .. },
            ) => Some(APPLY_AFTER_SUBMIT_FAILED),
            _ => None,
        };
    }

    err.source().and_then(post_submit_code)
}

/// [`BATCH_SUBMISSION_OUTCOME_UNKNOWN`] for an indeterminate batch submission.
fn batch_outcome_unknown_code(err: &(dyn Error + 'static)) -> Option<&'static str> {
    if let Some(client_error) = err.downcast_ref::<ClientError>() {
        return match client_error {
            ClientError::BatchBuilder(BatchBuilderError::BatchSubmissionOutcomeUnknown {
                ..
            }) => Some(BATCH_SUBMISSION_OUTCOME_UNKNOWN),
            _ => None,
        };
    }

    err.source().and_then(batch_outcome_unknown_code)
}

/// Code for MASM that failed to assemble or link, raised with [`js_compile_error`] and
/// `from_str_err_with_code`. Browser callers read it as `error.code`, Node.js callers as a message
/// prefix.
pub(crate) const MASM_COMPILE_FAILED: &str = "MASM_COMPILE_FAILED";

/// Code for a transaction whose program failed in the VM, for example a failing `assert`. The
/// message carries the VM diagnostic. Wider cause and span detail is tracked in #192.
pub(crate) const TRANSACTION_EXECUTION_FAILED: &str = "TRANSACTION_EXECUTION_FAILED";

/// [`TRANSACTION_EXECUTION_FAILED`] for a failed transaction program. `Unauthorized` is the
/// signing flow rather than a failure, so it keeps no code.
fn execution_failed_code(err: &(dyn Error + 'static)) -> Option<&'static str> {
    if let Some(ClientError::TransactionExecutorError(
        TransactionExecutorError::TransactionProgramExecutionFailed(_),
    )) = err.downcast_ref::<ClientError>()
    {
        return Some(TRANSACTION_EXECUTION_FAILED);
    }

    err.source().and_then(execution_failed_code)
}

/// Maps the typed [`ClientError`] variants that JS callers need to distinguish
/// to stable string codes (exposed as the `code` property on the thrown JS
/// error). Only the variants consumers branch on are mapped; everything else
/// returns `None`.
#[cfg(feature = "browser")]
fn code_from_error(err: &(dyn Error + 'static)) -> Option<&'static str> {
    if let Some(code) = post_submit_code(err) {
        return Some(code);
    }
    if let Some(code) = batch_outcome_unknown_code(err) {
        return Some(code);
    }
    if let Some(code) = execution_failed_code(err) {
        return Some(code);
    }

    if let Some(client_error) = err.downcast_ref::<ClientError>() {
        return match client_error {
            ClientError::AccountNotFoundOnChain(_) => Some("ACCOUNT_NOT_FOUND_ON_CHAIN"),
            ClientError::AccountAlreadyTracked(_) => Some("ACCOUNT_ALREADY_TRACKED"),
            ClientError::AccountIsPrivate(_) => Some("ACCOUNT_IS_PRIVATE"),
            ClientError::AccountNotAllowlisted(_) => Some("ACCOUNT_NOT_ALLOWLISTED"),
            ClientError::AccountAlreadyAllowed(_) => Some("ACCOUNT_ALREADY_ALLOWED"),
            // The node's verdict on a registration travels inside the RPC error rather than as
            // a `ClientError` variant of its own.
            ClientError::RpcError(rpc_error) => registration_code(rpc_error),
            _ => None,
        };
    }

    if let Some(rpc_error) = err.downcast_ref::<RpcError>() {
        return registration_code(rpc_error);
    }

    err.source().and_then(code_from_error)
}

/// Maps the reasons a node rejects an account registration to stable string codes, for the
/// `registerAccount` callers that branch on them. `None` for every other RPC error.
#[cfg(feature = "browser")]
fn registration_code(err: &RpcError) -> Option<&'static str> {
    use miden_client::rpc::{EndpointError, RegisterAccountError};

    let RpcError::RequestError {
        endpoint_error: Some(EndpointError::RegisterAccount(reason)),
        ..
    } = err
    else {
        return None;
    };
    Some(match reason {
        RegisterAccountError::InvitationNotFound => "INVITATION_NOT_FOUND",
        RegisterAccountError::AlreadyRegistered => "ALREADY_REGISTERED",
        RegisterAccountError::InvalidRequest(_) => "INVALID_REGISTRATION_REQUEST",
    })
}

#[cfg(test)]
mod post_submit_code_tests {
    use miden_client::block::BlockNumber;
    use miden_client::store::StoreError;
    use miden_client::transaction::{
        BatchBuilderError,
        BatchStoreUpdate,
        TransactionStoreUpdateError,
    };
    use miden_client_core::store::NoteUpdates;

    use super::*;

    #[derive(Debug, thiserror::Error)]
    #[error("wrapper")]
    struct Wrapper(#[source] ClientError);

    fn store_error() -> StoreError {
        StoreError::DatabaseError("disk full".to_string())
    }

    fn batch_apply_failed() -> ClientError {
        ClientError::BatchBuilder(BatchBuilderError::BatchSubmittedButApplyFailed {
            block_num: BlockNumber::from(7u32),
            pending_update: Box::new(BatchStoreUpdate::new(
                Vec::new(),
                BlockNumber::from(7u32),
                NoteUpdates::default(),
                Vec::new(),
            )),
            source: store_error(),
        })
    }

    fn batch_update_build_failed() -> ClientError {
        ClientError::BatchBuilder(BatchBuilderError::BatchSubmittedButUpdateBuildFailed {
            block_num: BlockNumber::from(7u32),
            source: TransactionStoreUpdateError::Store(store_error()),
        })
    }

    #[test]
    fn batch_post_submit_variants_carry_the_code() {
        assert_eq!(post_submit_code(&batch_apply_failed()), Some(APPLY_AFTER_SUBMIT_FAILED));
        assert_eq!(post_submit_code(&batch_update_build_failed()), Some(APPLY_AFTER_SUBMIT_FAILED));
    }

    #[test]
    fn code_survives_being_wrapped() {
        assert_eq!(
            post_submit_code(&Wrapper(batch_apply_failed())),
            Some(APPLY_AFTER_SUBMIT_FAILED)
        );
    }

    #[test]
    fn other_batch_errors_carry_no_code() {
        let err = ClientError::BatchBuilder(BatchBuilderError::Empty);
        assert_eq!(post_submit_code(&err), None);
        assert_eq!(batch_outcome_unknown_code(&err), None);
    }

    #[cfg(feature = "nodejs")]
    struct MockMintBatchFixture {
        _store_dir: std::path::PathBuf,
        client: WebClient,
        faucet_id: models::account_id::AccountId,
        request: models::transaction_request::TransactionRequest,
    }

    #[cfg(feature = "nodejs")]
    impl Drop for MockMintBatchFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self._store_dir);
        }
    }

    #[cfg(feature = "nodejs")]
    async fn setup_mock_mint_batch(prefix: &str) -> MockMintBatchFixture {
        use crate::models::account_storage_mode::AccountStorageMode;
        use crate::models::auth_scheme::AuthScheme;
        use crate::models::note_type::NoteType;
        use crate::platform::u64_to_js_u64;

        let root = std::env::temp_dir().join(format!("{prefix}-{:032x}", rand::random::<u128>()));
        std::fs::create_dir(&root).unwrap();
        let client = WebClient::new();
        client
            .create_mock_client(
                root.join("store.sqlite3").into_os_string().into_string().unwrap(),
                root.join("keys").into_os_string().into_string().unwrap(),
                None,
                None,
                None,
            )
            .await
            .unwrap();

        let storage = AccountStorageMode::private();
        let auth = AuthScheme::AuthRpoFalcon512;
        let wallet = client.new_wallet(&storage, auth, None, None).await.unwrap();
        let faucet = client
            .new_faucet(
                &storage,
                false,
                "DAG".into(),
                "DAG".into(),
                8,
                u64_to_js_u64(10_000_000),
                auth,
                None,
            )
            .await
            .unwrap();
        let request = client
            .new_mint_transaction_request(
                &wallet.id(),
                &faucet.id(),
                NoteType::Private,
                u64_to_js_u64(1_000),
            )
            .await
            .unwrap();

        MockMintBatchFixture {
            _store_dir: root,
            client,
            faucet_id: faucet.id(),
            request,
        }
    }

    #[cfg(feature = "nodejs")]
    async fn fail_next_submit_proven_batch(client: &WebClient) {
        use miden_client::rpc::{GrpcError, RpcEndpoint, RpcError};

        client.mock_rpc_api.lock().await.as_ref().unwrap().fail_next_call(
            RpcEndpoint::SubmitProvenBatch,
            RpcError::RequestError {
                endpoint: RpcEndpoint::SubmitProvenBatch,
                error_kind: GrpcError::Unavailable,
                endpoint_error: None,
                source: None,
            },
        );
    }

    #[cfg(feature = "nodejs")]
    #[tokio::test]
    async fn node_distinguishes_an_indeterminate_batch_submission() {
        let fixture = setup_mock_mint_batch("web-sdk-batch").await;
        fail_next_submit_proven_batch(&fixture.client).await;

        let mut inner = fixture.client.get_mut_inner().await;
        let native = inner.as_mut().unwrap();
        let mut batch = native.new_transaction_batch();
        Box::pin(native.push_to_batch(
            &mut batch,
            fixture.faucet_id.into(),
            (&fixture.request).into(),
        ))
        .await
        .unwrap();
        let err = Box::pin(native.submit_transaction_batch(batch)).await.unwrap_err();

        assert_eq!(post_submit_code(&err), None);
        assert_eq!(batch_outcome_unknown_code(&err), Some(BATCH_SUBMISSION_OUTCOME_UNKNOWN));
        let err = js_error_with_context(err, "failed to submit transaction batch");
        assert!(err.reason.starts_with("BATCH_SUBMISSION_OUTCOME_UNKNOWN: failed to submit"));
        assert_eq!(err.reason.matches(BATCH_SUBMISSION_OUTCOME_UNKNOWN).count(), 1);
    }

    #[cfg(feature = "nodejs")]
    #[tokio::test]
    async fn node_submit_new_transaction_batch_surfaces_indeterminate_error() {
        use crate::models::batch_item::BatchItem;

        let fixture = setup_mock_mint_batch("web-sdk-node-submit").await;
        fail_next_submit_proven_batch(&fixture.client).await;

        let err = fixture
            .client
            .submit_new_transaction_batch(vec![BatchItem::new(
                &fixture.faucet_id,
                &fixture.request,
            )])
            .await
            .unwrap_err();
        assert!(err.reason.starts_with("BATCH_SUBMISSION_OUTCOME_UNKNOWN: failed to submit"));
        assert_eq!(err.reason.matches(BATCH_SUBMISSION_OUTCOME_UNKNOWN).count(), 1);
    }

    #[cfg(feature = "nodejs")]
    #[tokio::test]
    async fn node_batch_outcome_unknown_and_retry() {
        use crate::models::batch_item::BatchItem;
        use crate::models::transaction_filter::TransactionFilter;

        let fixture = setup_mock_mint_batch("web-sdk-node-retry").await;
        fail_next_submit_proven_batch(&fixture.client).await;

        let first = fixture
            .client
            .submit_new_transaction_batch_outcome(vec![BatchItem::new(
                &fixture.faucet_id,
                &fixture.request,
            )])
            .await
            .unwrap();
        assert!(first.block_number.is_none());
        assert_eq!(first.error_code.as_deref(), Some(BATCH_SUBMISSION_OUTCOME_UNKNOWN));
        assert!(first.error_message.as_deref().is_some_and(|msg| {
            msg.starts_with("BATCH_SUBMISSION_OUTCOME_UNKNOWN: failed to submit")
        }));
        let submission = first.submission.expect("missing submission handle");
        let expected_ids: Vec<String> =
            submission.transaction_ids().into_iter().map(|id| id.to_hex()).collect();
        assert_eq!(expected_ids.len(), 1);
        assert_eq!(first.transaction_ids.as_ref(), Some(&expected_ids));
        assert!(
            fixture
                .client
                .get_transactions(TransactionFilter::all())
                .await
                .unwrap()
                .is_empty()
        );

        fail_next_submit_proven_batch(&fixture.client).await;
        let second = fixture.client.retry_proven_batch_outcome(&submission).await.unwrap();
        assert!(second.block_number.is_none());
        assert_eq!(second.error_code.as_deref(), Some(BATCH_SUBMISSION_OUTCOME_UNKNOWN));
        assert!(second.error_message.as_deref().is_some_and(|msg| {
            msg.starts_with("BATCH_SUBMISSION_OUTCOME_UNKNOWN: failed to retry")
        }));
        let submission2 = second.submission.expect("missing retry submission handle");
        assert_eq!(second.transaction_ids.as_ref(), Some(&expected_ids));

        let final_outcome = fixture.client.retry_proven_batch_outcome(&submission2).await.unwrap();
        assert!(final_outcome.block_number.is_some());
        assert!(final_outcome.error_code.is_none());
        assert!(final_outcome.error_message.is_none());
        assert!(final_outcome.submission.is_none());
        assert!(final_outcome.transaction_ids.is_none());

        let stored = fixture.client.get_transactions(TransactionFilter::all()).await.unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].id().to_hex(), expected_ids[0]);
    }

    #[cfg(feature = "nodejs")]
    #[test]
    fn node_prefixes_the_compile_code_once() {
        let err = js_compile_error(store_error(), "failed to compile transaction script");
        assert!(
            err.reason
                .starts_with("MASM_COMPILE_FAILED: failed to compile transaction script")
        );
        assert_eq!(err.reason.matches(MASM_COMPILE_FAILED).count(), 1);
    }

    #[cfg(feature = "nodejs")]
    #[test]
    fn node_prefixes_the_code_once() {
        let err = js_error_with_context(batch_apply_failed(), "failed to submit transaction batch");
        assert!(err.reason.starts_with("ApplyTransactionAfterSubmitFailed: failed to submit"));
        assert_eq!(err.reason.matches(APPLY_AFTER_SUBMIT_FAILED).count(), 1);

        let err = js_post_submit_error(store_error(), "failed to apply transaction result");
        assert!(
            err.reason.starts_with(
                "ApplyTransactionAfterSubmitFailed: failed to apply transaction result"
            )
        );
        assert_eq!(err.reason.matches(APPLY_AFTER_SUBMIT_FAILED).count(), 1);

        let err = js_error_with_context(
            ClientError::BatchBuilder(BatchBuilderError::Empty),
            "failed to submit transaction batch",
        );
        assert!(!err.reason.contains(APPLY_AFTER_SUBMIT_FAILED));
    }
}

#[cfg(all(test, feature = "nodejs"))]
mod concurrent_local_reads_tests {
    use std::path::PathBuf;

    use crate::WebClient;
    use crate::models::account_storage_mode::AccountStorageMode;
    use crate::models::auth_scheme::AuthScheme;
    use crate::models::note_filter::{NoteFilter, NoteFilterTypes};
    use crate::models::transaction_filter::TransactionFilter;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn node_local_reads_complete_while_inner_is_exclusively_locked() {
        let root = std::env::temp_dir()
            .join(format!("web-sdk-concurrent-reads-{:032x}", rand::random::<u128>()));
        std::fs::create_dir(&root).unwrap();
        let _dir = TempDir(root.clone());

        let client = WebClient::new();
        client
            .create_mock_client(
                root.join("store.sqlite3").into_os_string().into_string().unwrap(),
                root.join("keys").into_os_string().into_string().unwrap(),
                Some(vec![7u8; 32]),
                None,
                None,
            )
            .await
            .unwrap();

        let storage = AccountStorageMode::private();
        let auth = AuthScheme::AuthRpoFalcon512;
        let wallet = client.new_wallet(&storage, auth, None, Some(true)).await.unwrap();
        client.set_setting("theme".to_string(), b"dark".to_vec()).await.unwrap();

        // Hold the exclusive `inner` lock, simulating an in-flight sync or proof.
        let mut inner_guard = client.get_mut_inner().await;

        let accounts = client.get_accounts().await.unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].id().to_string(), wallet.id().to_string());

        assert!(client.get_account(&wallet.id()).await.unwrap().is_some());
        let _vault = client.get_account_vault(&wallet.id()).await.unwrap();
        let _storage = client.get_account_storage(&wallet.id()).await.unwrap();
        assert!(client.get_account_code(&wallet.id()).await.unwrap().is_some());
        let reader = client.account_reader(&wallet.id()).await.unwrap();
        assert_eq!(reader.nonce().await.unwrap().to_string(), "0");
        assert_eq!(client.get_sync_height().await.unwrap(), 0);
        assert_eq!(client.get_setting("theme".to_string()).await.unwrap(), Some(b"dark".to_vec()));
        assert_eq!(client.list_setting_keys().await.unwrap(), vec!["theme".to_string()]);
        let _tags = client.list_tags().await.unwrap();
        let _input_notes = client
            .get_input_notes(NoteFilter::new(NoteFilterTypes::All, None, None, None, None))
            .await
            .unwrap();
        let _output_notes = client
            .get_output_notes(NoteFilter::new(NoteFilterTypes::All, None, None, None, None))
            .await
            .unwrap();
        let _txs = client.get_transactions(TransactionFilter::all()).await.unwrap();
        let _lineages = client.get_pswap_lineages().await.unwrap();
        let _faucet = client.fee_faucet_id().await.unwrap();
        let _protocol = client.protocol_config().await.unwrap();
        let _store_id = client.store_identifier().await.unwrap();
        let _builder = client.create_code_builder().await.unwrap();

        // Apply a new committed setting via `inner` and release it.
        inner_guard
            .as_mut()
            .unwrap()
            .set_setting("theme".to_string(), b"light".to_vec())
            .await
            .unwrap();
        drop(inner_guard);

        assert_eq!(client.get_setting("theme".to_string()).await.unwrap(), Some(b"light".to_vec()));
    }
}
