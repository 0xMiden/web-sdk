use alloc::collections::BTreeSet;
use alloc::string::{String, ToString};
use alloc::sync::Arc;
use core::cell::RefCell;
use core::convert::Infallible;

use miden_client::account::AccountId;
use miden_client::auth::{
    AuthSecretKey,
    PublicKey,
    PublicKeyCommitment,
    Signature,
    SigningInputs,
    TransactionAuthenticator,
};
use miden_client::keystore::{KeyStoreError, Keystore};
use miden_client::utils::RwLock;
use miden_client::{AuthenticationError, Word as NativeWord};
use miden_protocol::utils::serde::Serializable;
use rand::{Rng, TryCryptoRng, TryRng};
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::js_sys::Function;

use crate::models::auth_secret_key::AuthSecretKey as WebAuthSecretKey;
use crate::web_keystore_callbacks::{
    GetKeyCallback,
    InsertKeyCallback,
    SignCallback,
    decode_secret_key_from_bytes,
};
use crate::web_keystore_db::{
    get_account_auth_by_pub_key_commitment,
    get_account_id_by_key_commitment,
    get_key_commitments_by_account_id,
    insert_account_auth,
    insert_account_key_mapping,
    remove_account_auth,
    remove_all_mappings_for_key,
};

/// A web-based keystore that stores keys in [browser's local storage](https://developer.mozilla.org/en-US/docs/Web/API/Web_Storage_API)
/// and provides transaction authentication functionality.
#[derive(Clone)]
pub struct WebKeyStore<R: Rng> {
    /// The random number generator used to generate signatures.
    rng: Arc<RwLock<R>>,
    callbacks: Arc<JsCallbacks>,
    /// The database ID for `IndexedDB` operations.
    db_id: String,
}

struct JsCallbacks {
    get_key: Option<GetKeyCallback>,
    insert_key: Option<InsertKeyCallback>,
    sign: Option<SignCallback>,
    /// The latest raw sign rejection or readable external getKey failure.
    /// Mutating `WebClient` calls are serialized, so this slot has a single writer.
    last_auth_error: RefCell<JsValue>,
    /// A failed getKey lookup remains available for the transaction error even if sign also fails.
    last_get_key_error: RefCell<Option<String>>,
}

// Since Function / JsValue are not Send/Sync, we need to explicitly mark
// our struct as Send + Sync. This is safe in WASM because it's
// single-threaded; RefCell's !Sync nature is also absorbed here.
unsafe impl Send for JsCallbacks {}
unsafe impl Sync for JsCallbacks {}

impl<R: Rng> WebKeyStore<R> {
    /// Creates a new instance of the web keystore with the provided RNG.
    pub fn new(rng: R, db_id: String) -> Self {
        WebKeyStore {
            rng: Arc::new(RwLock::new(rng)),
            callbacks: Arc::new(JsCallbacks {
                get_key: None,
                insert_key: None,
                sign: None,
                last_auth_error: RefCell::new(JsValue::NULL),
                last_get_key_error: RefCell::new(None),
            }),
            db_id,
        }
    }

    /// Creates a new instance with optional JavaScript callbacks.
    /// When provided, these callbacks override the default `IndexedDB` storage and local signing.
    pub fn new_with_callbacks(
        rng: R,
        db_id: String,
        get_key: Option<Function>,
        insert_key: Option<Function>,
        sign: Option<Function>,
    ) -> Self {
        WebKeyStore {
            rng: Arc::new(RwLock::new(rng)),
            callbacks: Arc::new(JsCallbacks {
                get_key: get_key.map(GetKeyCallback),
                insert_key: insert_key.map(InsertKeyCallback),
                sign: sign.map(SignCallback),
                last_auth_error: RefCell::new(JsValue::NULL),
                last_get_key_error: RefCell::new(None),
            }),
            db_id,
        }
    }

    /// Returns the latest raw sign rejection or readable external getKey failure.
    /// Returns [`JsValue::NULL`] after a successful sign or `getKey` callback,
    /// or when `executeTransaction` starts.
    pub fn last_auth_error(&self) -> JsValue {
        self.callbacks.last_auth_error.borrow().clone()
    }

    pub(crate) fn last_get_key_error(&self) -> Option<String> {
        self.callbacks.last_get_key_error.borrow().clone()
    }

    /// Records a raw sign rejection or readable getKey failure.
    fn record_auth_error(&self, err: JsValue) {
        *self.callbacks.last_auth_error.borrow_mut() = err;
    }

    fn record_get_key_error(&self, detail: String) {
        *self.callbacks.last_get_key_error.borrow_mut() = Some(detail.clone());
        self.record_auth_error(JsValue::from_str(&detail));
    }

    /// Clears callback detail before a new transaction or key lookup.
    pub(crate) fn clear_auth_error(&self) {
        *self.callbacks.last_auth_error.borrow_mut() = JsValue::NULL;
        *self.callbacks.last_get_key_error.borrow_mut() = None;
    }

    pub(crate) async fn ensure_imported_key(
        &self,
        key: &AuthSecretKey,
        account_id: AccountId,
    ) -> Result<(), KeyStoreError> {
        let Some(get_key) = &self.callbacks.get_key else {
            return self.add_key(key, account_id).await;
        };

        let commitment = key.public_key().to_commitment();
        let matches = async || match get_key.get_secret_key(commitment).await? {
            None => Ok(false),
            Some(stored)
                if stored.public_key().to_commitment() == commitment
                    && stored.to_bytes() == key.to_bytes() =>
            {
                Ok(true)
            },
            Some(_) => Err(KeyStoreError::StorageError(
                "stored secret does not match the key being imported".to_string(),
            )),
        };

        if !matches().await? {
            if self.callbacks.insert_key.is_none() {
                return Err(Self::missing_insert_key_error());
            }
            // The external store may have saved the key before its response failed.
            if let Err(err) = self.add_key_without_account(key).await
                && !matches().await?
            {
                return Err(err);
            }
        }
        self.store_key_mapping(account_id, commitment).await
    }

    async fn store_key_mapping(
        &self,
        account_id: AccountId,
        commitment: PublicKeyCommitment,
    ) -> Result<(), KeyStoreError> {
        insert_account_key_mapping(
            &self.db_id,
            account_id.to_hex(),
            NativeWord::from(commitment).to_hex(),
        )
        .await
        .map_err(|err| {
            KeyStoreError::StorageError(format!(
                "Failed to insert account key mapping into IndexedDB: {}",
                idxdb_store::js_error_message(&err),
            ))
        })
    }

    /// Adds a secret key to the keystore without updating account mappings.
    ///
    /// This is an internal method. Use [`Keystore::add_key`] instead.
    fn missing_insert_key_error() -> KeyStoreError {
        KeyStoreError::StorageError(
            "External keystore cannot store secret keys without an insertKey callback".to_string(),
        )
    }

    async fn add_key_without_account(&self, key: &AuthSecretKey) -> Result<(), KeyStoreError> {
        if let Some(insert_key_cb) = &self.callbacks.as_ref().insert_key {
            let sk = WebAuthSecretKey::from(key.clone());
            insert_key_cb.insert_key(&sk).await?;
            return Ok(());
        }

        if self.callbacks.get_key.is_some() {
            return Err(Self::missing_insert_key_error());
        }

        let pub_key_commitment = NativeWord::from(key.public_key().to_commitment()).to_hex();
        let secret_key_hex = hex::encode(key.to_bytes());

        insert_account_auth(&self.db_id, pub_key_commitment, secret_key_hex)
            .await
            .map_err(|err| {
                KeyStoreError::StorageError(format!(
                    "Failed to insert item into IndexedDB: {}",
                    idxdb_store::js_error_message(&err),
                ))
            })?;

        Ok(())
    }
}

/// Falcon signing takes a `CryptoRng`. The keystore stores the client's coin,
/// and that marker trait is not implemented on the foreign type, so the guard
/// is wrapped for the one call that needs it.
struct SigningRng<'a, R>(&'a mut R);

impl<R: Rng> TryRng for SigningRng<'_, R> {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        Ok(self.0.next_u32())
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        Ok(self.0.next_u64())
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Self::Error> {
        self.0.fill_bytes(dest);
        Ok(())
    }
}

impl<R: Rng> TryCryptoRng for SigningRng<'_, R> {}

impl<R: Rng> TransactionAuthenticator for WebKeyStore<R> {
    /// Gets a signature over a message, given a public key.
    ///
    /// The public key should correspond to one of the keys tracked by the keystore.
    ///
    /// # Errors
    /// If the public key isn't found in the store, [`AuthenticationError::UnknownPublicKey`] is
    /// returned.
    async fn get_signature(
        &self,
        pub_key: PublicKeyCommitment,
        signing_inputs: &SigningInputs,
    ) -> Result<Signature, AuthenticationError> {
        // If a JavaScript signing callback is provided, use it directly.
        // On success, clear any previously-recorded sign error; on failure,
        // capture the raw JsValue thrown so consumers can recover structured
        // info (e.g. a `reason` property indicating the wallet was locked)
        // via [`crate::WebClient::last_auth_error`].
        if let Some(sign_cb) = &self.callbacks.as_ref().sign {
            match sign_cb.sign(pub_key.into(), signing_inputs).await {
                Ok(sig) => {
                    self.clear_auth_error();
                    return Ok(sig);
                },
                Err(err) => {
                    self.record_auth_error(err.raw);
                    return Err(err.auth_err);
                },
            }
        }
        let message = signing_inputs.to_commitment();

        let secret_key = self
            .get_key(pub_key)
            .await
            .map_err(|err| AuthenticationError::other(err.to_string()))?;

        let mut rng = self.rng.write();

        let signature = match secret_key {
            Some(AuthSecretKey::Falcon512Poseidon2(k)) => {
                let mut signing_rng = SigningRng(&mut *rng);
                Signature::Falcon512Poseidon2(k.sign_with_rng(message, &mut signing_rng))
            },
            Some(AuthSecretKey::EcdsaK256Keccak(k)) => Signature::EcdsaK256Keccak(k.sign(message)),
            Some(other_k) => other_k.sign(message),
            None => return Err(AuthenticationError::UnknownPublicKey(pub_key)),
        };

        Ok(signature)
    }

    /// Retrieves a public key for a specific public key commitment.
    async fn get_public_key(
        &self,
        pub_key_commitment: PublicKeyCommitment,
    ) -> Option<Arc<PublicKey>> {
        self.get_key(pub_key_commitment)
            .await
            .ok()
            .flatten()
            .map(|key| Arc::new(key.public_key()))
    }
}

#[async_trait::async_trait(?Send)]
impl<R: Rng> Keystore for WebKeyStore<R> {
    async fn add_key(
        &self,
        key: &AuthSecretKey,
        account_id: AccountId,
    ) -> Result<(), KeyStoreError> {
        let pub_key_commitment = key.public_key().to_commitment();
        self.add_key_without_account(key).await?;
        self.store_key_mapping(account_id, pub_key_commitment).await
    }

    async fn remove_key(&self, pub_key: PublicKeyCommitment) -> Result<(), KeyStoreError> {
        let pub_key_hex = NativeWord::from(pub_key).to_hex();

        // Remove all account-key mappings for this key
        remove_all_mappings_for_key(&self.db_id, pub_key_hex.clone())
            .await
            .map_err(|err| {
                KeyStoreError::StorageError(format!(
                    "Failed to remove account key mappings from IndexedDB: {}",
                    idxdb_store::js_error_message(&err),
                ))
            })?;

        // Remove the key itself
        remove_account_auth(&self.db_id, pub_key_hex).await.map_err(|err| {
            KeyStoreError::StorageError(format!(
                "Failed to remove key from IndexedDB: {}",
                idxdb_store::js_error_message(&err),
            ))
        })?;

        Ok(())
    }

    /// Retrieves a secret key from the keystore given the commitment of a public key.
    async fn get_key(
        &self,
        pub_key: PublicKeyCommitment,
    ) -> Result<Option<AuthSecretKey>, KeyStoreError> {
        if let Some(get_key_cb) = &self.callbacks.as_ref().get_key {
            self.clear_auth_error();
            let result = get_key_cb.get_secret_key(pub_key).await;
            if let Err(err) = &result {
                // get_public_key returns Option, so retain the failure before it is discarded.
                self.record_get_key_error(err.to_string());
            }
            return result;
        }
        let pub_key_commitment = NativeWord::from(pub_key).to_hex();
        let secret_key_hex =
            get_account_auth_by_pub_key_commitment(&self.db_id, pub_key_commitment)
                .await
                .map_err(|err| {
                    KeyStoreError::StorageError(format!(
                        "Failed to get secret key from IndexedDB: {}",
                        idxdb_store::js_error_message(&err),
                    ))
                })?;

        let Some(secret_key_hex) = secret_key_hex else {
            return Ok(None);
        };

        let secret_key_bytes = hex::decode(secret_key_hex).map_err(|err| {
            KeyStoreError::DecodingError(format!("error decoding secret key hex: {err:?}"))
        })?;

        let secret_key = decode_secret_key_from_bytes(&secret_key_bytes)?;
        Ok(Some(secret_key))
    }

    async fn get_account_id_by_key_commitment(
        &self,
        pub_key_commitment: PublicKeyCommitment,
    ) -> Result<Option<AccountId>, KeyStoreError> {
        let pub_key_hex = NativeWord::from(pub_key_commitment).to_hex();

        let account_id_hex = get_account_id_by_key_commitment(&self.db_id, pub_key_hex)
            .await
            .map_err(|err| {
                KeyStoreError::StorageError(format!(
                    "Failed to get account id by key commitment from IndexedDB: {}",
                    idxdb_store::js_error_message(&err),
                ))
            })?;

        match account_id_hex {
            Some(hex) => {
                let id = AccountId::from_hex(&hex).map_err(|err| {
                    KeyStoreError::DecodingError(format!("error decoding account id hex: {err:?}"))
                })?;
                Ok(Some(id))
            },
            None => Ok(None),
        }
    }

    async fn get_account_key_commitments(
        &self,
        account_id: &AccountId,
    ) -> Result<BTreeSet<PublicKeyCommitment>, KeyStoreError> {
        let account_id_hex = account_id.to_hex();

        let commitment_hexes = get_key_commitments_by_account_id(&self.db_id, account_id_hex)
            .await
            .map_err(|err| {
                KeyStoreError::StorageError(format!(
                    "Failed to get key commitments from IndexedDB: {}",
                    idxdb_store::js_error_message(&err),
                ))
            })?;

        let commitments = commitment_hexes
            .into_iter()
            .filter_map(|hex| {
                NativeWord::try_from(hex.as_str()).ok().map(PublicKeyCommitment::from)
            })
            .collect();

        Ok(commitments)
    }
}
