use js_export_macro::js_export;
use miden_client::account::Account as NativeAccount;
use miden_client::rpc::domain::account::{AccountFetch, StorageMapFetch};
use miden_client::transaction::ForeignAccount as NativeForeignAccount;

use crate::js_error_with_context;
use crate::models::account::Account;
use crate::models::account_id::AccountId;
use crate::models::account_storage_requirements::AccountStorageRequirements;
use crate::platform::JsErr;

/// Description of a foreign account referenced by a transaction.
#[js_export]
#[derive(Clone)]
pub struct ForeignAccount(NativeForeignAccount);

#[js_export]
impl ForeignAccount {
    /// Creates a foreign account entry for a public account with given storage requirements.
    ///
    /// The storage requirements are borrowed, so the caller can reuse them for later calls.
    pub fn public(
        account_id: &AccountId,
        storage_requirements: &AccountStorageRequirements,
    ) -> Result<ForeignAccount, JsErr> {
        let fetch =
            AccountFetch::new().with_storage(StorageMapFetch::Slots(storage_requirements.into()));
        let native_foreign_account = NativeForeignAccount::public(account_id.into(), fetch)
            .map_err(|e| js_error_with_context(e, "Failed to create public foreign account"));

        Ok(ForeignAccount(native_foreign_account?))
    }

    /// Creates a foreign account entry for a private account, whose state the caller supplies.
    pub fn private(account: &Account) -> Result<ForeignAccount, JsErr> {
        let native_account: NativeAccount = account.into();
        let native_foreign_account = NativeForeignAccount::private(&native_account)
            .map_err(|e| js_error_with_context(e, "Failed to create private foreign account"))?;

        Ok(ForeignAccount(native_foreign_account))
    }

    /// Returns the required storage slots/keys for this foreign account.
    #[js_export(js_name = "storageSlotRequirements")]
    pub fn storage_slot_requirements(&self) -> AccountStorageRequirements {
        match self.0.fetch().map(AccountFetch::storage) {
            Some(StorageMapFetch::Slots(requirements)) => requirements.clone().into(),
            _ => miden_client::rpc::domain::account::AccountStorageRequirements::default().into(),
        }
    }

    /// Returns the ID of the foreign account.
    #[js_export(js_name = "accountId")]
    pub fn account_id(&self) -> AccountId {
        self.0.account_id().into()
    }
}

// CONVERSIONS
// ================================================================================================

impl From<ForeignAccount> for NativeForeignAccount {
    fn from(foreign_account: ForeignAccount) -> Self {
        foreign_account.0
    }
}

impl From<&ForeignAccount> for NativeForeignAccount {
    fn from(foreign_account: &ForeignAccount) -> Self {
        foreign_account.0.clone()
    }
}

impl_napi_from_value!(ForeignAccount);
