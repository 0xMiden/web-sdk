use js_export_macro::js_export;
use miden_client::account::AccountDelta as NativeAccountDelta;
use miden_objects::proto;

use crate::models::account_id::AccountId;
use crate::models::felt::Felt;
use crate::platform::{JsBytes, JsErr};
use crate::serialization::{decode_message, encode_message};

/// `AccountDelta` stores the differences between two account states.
///
/// The differences are represented as follows:
/// - `storage`: an `AccountStoragePatch` with the absolute final values of changed storage slots
///   (storage changes have identical semantics in the delta and patch models).
/// - `vault`: an `AccountVaultDelta` object that contains the relative changes to the account
///   vault.
/// - `nonce`: if the nonce of the account has changed, the new nonce is stored here.
#[derive(Clone)]
#[js_export]
pub struct AccountDelta(NativeAccountDelta);

pub mod vault;

use vault::AccountVaultDelta;

use crate::models::account_patch::storage::AccountStoragePatch;

#[js_export]
impl AccountDelta {
    /// Serializes the account delta into bytes, as the canonical `miden_objects` Protobuf
    /// `account.AccountDelta` message.
    pub fn serialize(&self) -> JsBytes {
        encode_message(&proto::account::AccountDelta::from(&self.0))
    }

    /// Deserializes an account delta from the bytes of its `miden_objects` Protobuf message.
    pub fn deserialize(bytes: JsBytes) -> Result<AccountDelta, JsErr> {
        decode_message::<proto::account::AccountDelta>(&bytes).map(AccountDelta)
    }

    /// Returns the affected account ID.
    pub fn id(&self) -> AccountId {
        self.0.id().into()
    }

    /// Returns true if there are no changes.
    #[js_export(js_name = "isEmpty")]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns the storage patch (storage changes are absolute in both models).
    pub fn storage(&self) -> AccountStoragePatch {
        self.0.storage().into()
    }
    /// Returns the vault delta.
    pub fn vault(&self) -> AccountVaultDelta {
        self.0.vault().into()
    }

    /// Returns the nonce change.
    #[js_export(js_name = "nonceDelta")]
    pub fn nonce_delta(&self) -> Felt {
        self.0.nonce_delta().into()
    }
}

// CONVERSIONS
// ================================================================================================

impl From<NativeAccountDelta> for AccountDelta {
    fn from(native_account_delta: NativeAccountDelta) -> Self {
        AccountDelta(native_account_delta)
    }
}

impl From<&NativeAccountDelta> for AccountDelta {
    fn from(native_account_delta: &NativeAccountDelta) -> Self {
        AccountDelta(native_account_delta.clone())
    }
}

impl From<AccountDelta> for NativeAccountDelta {
    fn from(account_delta: AccountDelta) -> Self {
        account_delta.0
    }
}

impl From<&AccountDelta> for NativeAccountDelta {
    fn from(account_delta: &AccountDelta) -> Self {
        account_delta.0.clone()
    }
}
