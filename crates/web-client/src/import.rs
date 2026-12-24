use js_export_macro::js_export;
use miden_client::account::{AccountFile as NativeAccountFile, AccountId as NativeAccountId};
use miden_client::auth::AuthSecretKey;
#[cfg(feature = "nodejs")]
use miden_client::keystore::Keystore;
use miden_client::note::NoteFile as NativeNoteFile;
use miden_client::{Client, ClientError};
#[cfg(feature = "browser")]
use wasm_bindgen::prelude::*;

use crate::helpers::generate_wallet;
use crate::models::account::Account;
use crate::models::account_file::AccountFile;
use crate::models::account_id::AccountId as JsAccountId;
use crate::models::account_storage_mode::AccountStorageMode;
use crate::models::auth::AuthScheme;
use crate::models::note_file::NoteFile;
use crate::platform::{ClientAuth, JsErr, from_str_err};
use crate::{WebClient, js_error_with_context};

impl WebClient {
    async fn ensure_account_untracked(
        client: &Client<ClientAuth>,
        account_id: NativeAccountId,
        context: &str,
    ) -> Result<(), JsErr> {
        if client
            .get_account_header(account_id)
            .await
            .map_err(|err| js_error_with_context(err, context))?
            .is_some()
        {
            return Err(js_error_with_context(
                ClientError::AccountAlreadyTracked(account_id),
                context,
            ));
        }
        Ok(())
    }

    async fn store_imported_key(
        keystore: &ClientAuth,
        key: &AuthSecretKey,
        account_id: NativeAccountId,
    ) -> Result<(), JsErr> {
        #[cfg(feature = "browser")]
        let result = keystore.ensure_imported_key(key, account_id).await;
        #[cfg(feature = "nodejs")]
        let result = keystore.add_key(key, account_id).await;
        result.map_err(|err| from_str_err(&err.to_string()))
    }
}

#[js_export]
impl WebClient {
    #[js_export(js_name = "importAccountFile")]
    pub async fn import_account_file(&self, account_file: AccountFile) -> Result<String, JsErr> {
        let keystore = self.get_keystore().await?;
        let account_data: NativeAccountFile = account_file.into();
        let (account, auth_secret_keys) = account_data.into_parts();
        let account_id = account.id();

        if account.is_new() && account.seed().is_none() {
            return Err(js_error_with_context(
                ClientError::AddNewAccountWithoutSeed,
                "failed to import account",
            ));
        }

        {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
            Self::ensure_account_untracked(client, account_id, "failed to import account").await?;
        }

        for key in &auth_secret_keys {
            Self::store_imported_key(&keystore, key, account_id).await?;
        }

        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        client
            .add_account(&account, false)
            .await
            .map_err(|err| js_error_with_context(err, "failed to import account"))?;

        Ok(format!("Imported account with ID: {account_id}"))
    }

    /// Imports a public account from its seed and stores its key first.
    ///
    /// Fetches the account at the client's sync height, so sync after the account is created on
    /// chain and before calling this method.
    #[js_export(js_name = "importPublicAccountFromSeed")]
    pub async fn import_public_account_from_seed(
        &self,
        init_seed: Vec<u8>,
        auth_scheme: AuthScheme,
    ) -> Result<Account, JsErr> {
        let keystore = self.get_keystore().await?;

        let (generated_acct, key_pair) =
            generate_wallet(&AccountStorageMode::public(), Some(init_seed), auth_scheme).await?;

        let native_id = generated_acct.id();

        {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
            Self::ensure_account_untracked(client, native_id, "failed to import public account")
                .await?;
        }

        Self::store_imported_key(&keystore, &key_pair, native_id).await?;

        {
            let mut guard = self.get_mut_inner().await;
            let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
            Self::ensure_account_untracked(client, native_id, "failed to import public account")
                .await?;
            client
                .import_account_by_id(native_id)
                .await
                .map_err(|err| js_error_with_context(err, "failed to import public account"))?;
        }

        Ok(Account::from(generated_acct))
    }

    /// Imports a public account by ID at the client's sync height.
    ///
    /// Sync after the account is created on chain and before calling this method; a never-synced
    /// client requests the genesis block.
    #[js_export(js_name = "importAccountById")]
    pub async fn import_account_by_id(&self, account_id: &JsAccountId) -> Result<(), JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;

        let native_id: NativeAccountId = account_id.into();

        client
            .import_account_by_id(native_id)
            .await
            .map_err(|err| js_error_with_context(err, "failed to import public account"))?;

        Ok(())
    }

    /// Imports a note file and returns the imported note's identifier.
    ///
    /// A note file that carries metadata — an explicit `NoteId` or a committed
    /// note with proof — resolves to a concrete `NoteId`, which is returned so
    /// the caller can look the note up with [`get_input_note`]. An expected-note
    /// file has no metadata and therefore no `NoteId` yet, so its
    /// metadata-independent details commitment is returned instead.
    ///
    /// Migration note (miden-client PR #2214): `Client::import_notes` now
    /// returns `Vec<NoteDetailsCommitment>` rather than `Vec<NoteId>`, since
    /// metadata-less imports have no note ID; this method recovers the `NoteId`
    /// from the note file when one is available.
    #[js_export(js_name = "importNoteFile")]
    pub async fn import_note_file(&self, note_file: NoteFile) -> Result<String, JsErr> {
        let mut guard = self.get_mut_inner().await;
        let client = guard.as_mut().ok_or_else(|| from_str_err("Client not initialized"))?;
        let native_note_file: NativeNoteFile = note_file.into();
        let identity = match &native_note_file {
            NativeNoteFile::NoteId(id) => id.to_string(),
            NativeNoteFile::Committed { note, .. } => note.id().to_string(),
            NativeNoteFile::ExpectedNote { details, .. } => details.commitment().to_hex(),
        };
        client
            .import_notes(&[native_note_file])
            .await
            .map(|_| identity)
            .map_err(|err| js_error_with_context(err, "failed to import note"))
    }
}

/// Imports store contents from a JSON string, replacing all existing data.
///
/// Use together with [`export_store`].
///
/// **Deprecated.** Create the client with the right `storeName` and manage store instances, or
/// restore only the state you need through the typed APIs (`accounts.import`, `notes.import`).
#[cfg(feature = "browser")]
#[wasm_bindgen(js_name = "importStore")]
pub async fn import_store(store_name: &str, store_dump: &str) -> Result<(), JsValue> {
    let store = idxdb_store::IdxdbStore::new(store_name.into()).await.map_err(|err| {
        from_str_err(&format!("failed to open store: {}", idxdb_store::js_error_message(&err)))
    })?;

    store
        .import_store(store_dump.to_string())
        .await
        .map_err(|err| from_str_err(&format!("failed to import store: {err}")))?;

    Ok(())
}
