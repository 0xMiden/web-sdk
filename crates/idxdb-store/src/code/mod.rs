//! The code registry: the MAST forests that the store knows and the procedure roots of each
//! forest. A sync adds the code that is committed on-chain, inside the sync transaction.
//!
//! The procedure roots are the leaves of the code tree. `IndexedDB` keeps only the leaves, and the
//! store keeps the tree in memory: it is built from the leaves on the first read, and each sync
//! adds the procedure roots it stored.

use alloc::string::String;
use alloc::sync::Arc;
use alloc::vec::Vec;

use miden_client::store::StoreError;
use miden_client::sync::CodeRegistryUpdate;
use miden_protocol::block::code_tree::{CodeTree, CodeTreeRoot, CodeWitness};
use miden_protocol::code::ProcedureRoot;
use miden_protocol::crypto::merkle::MerkleError;
use miden_protocol::utils::serde::{Deserializable, Serializable};
use miden_protocol::{MastForest, Word};
use serde::Deserialize;

mod js_bindings;
mod models;

use js_bindings::{idxdb_get_code_tree_stamp, idxdb_get_code_tree_state, idxdb_get_procedure};
use models::CodeForestIdxdbObject;

use crate::IdxdbStore;
use crate::promise::await_js;
use crate::sync::JsCodeForest;

/// Prepared code-tree update staged before the `IndexedDB` sync transaction commits.
pub(crate) struct PendingCodeTreeUpdate {
    base: Arc<CodeTree>,
    updated: Arc<CodeTree>,
    epoch: String,
}

#[derive(Deserialize)]
struct CodeTreeStamp {
    count: usize,
    epoch: String,
}

#[derive(Deserialize)]
struct CodeTreeState {
    roots: Vec<String>,
    epoch: String,
}

impl IdxdbStore {
    /// Prepares the code that a sync adds to the code registry: verifies that the code tree has
    /// the root that the update expects once it holds the procedure roots of the update, and
    /// serializes the MAST forests for the sync transaction, which writes them.
    ///
    /// Returns the forests to write and the staged code tree to pass to
    /// [`Self::commit_prepared_code_registry_update`] after the write landed. A forest without
    /// procedures is skipped.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError::MerkleStoreError`] with [`MerkleError::ConflictingRoots`] if the
    /// resulting code tree root does not equal the code tree root of the update.
    pub(crate) async fn prepare_code_registry_update(
        &self,
        update: &CodeRegistryUpdate,
    ) -> Result<(Vec<JsCodeForest>, Option<PendingCodeTreeUpdate>), StoreError> {
        let procedure_roots: Vec<ProcedureRoot> = update
            .code()
            .iter()
            .flat_map(|mast| mast.local_procedure_digests().map(ProcedureRoot::from_raw))
            .collect();

        let (base, epoch) = self.get_code_tree_with_epoch().await?;
        let pending = if procedure_roots.is_empty() {
            check_code_tree_root(update.code_tree_root(), base.root())?;
            None
        } else {
            let mut updated = (*base).clone();
            for procedure_root in procedure_roots {
                updated.insert(procedure_root).map_err(|err| {
                    StoreError::DatabaseError(format!("failed to update the code tree: {err}"))
                })?;
            }
            check_code_tree_root(update.code_tree_root(), updated.root())?;
            Some(PendingCodeTreeUpdate { base, updated: Arc::new(updated), epoch })
        };

        let forests = update
            .code()
            .iter()
            .filter_map(|mast| {
                let procedure_roots: Vec<String> =
                    mast.local_procedure_digests().map(|root| root.to_hex()).collect();
                if procedure_roots.is_empty() {
                    return None;
                }
                Some(JsCodeForest {
                    commitment: mast.commitment().to_hex(),
                    mast: mast.to_bytes(),
                    procedure_roots,
                })
            })
            .collect();

        Ok((forests, pending))
    }

    /// Returns the MAST forest that holds the procedure, or `None` if the procedure is not
    /// registered.
    pub(crate) async fn get_procedure(
        &self,
        procedure_root: ProcedureRoot,
    ) -> Result<Option<Arc<MastForest>>, StoreError> {
        let promise = idxdb_get_procedure(self.db_id(), procedure_root.as_word().to_hex());
        let forest: Option<CodeForestIdxdbObject> =
            await_js(promise, "failed to get procedure").await?;
        let Some(forest) = forest else {
            return Ok(None);
        };

        Ok(Some(Arc::new(MastForest::read_from_bytes(&forest.mast)?)))
    }

    /// Returns witnesses that prove the presence or absence of each procedure in `procedure_roots`
    /// against the code tree with root `code_tree_root`, in the same order as `procedure_roots`.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError::MerkleStoreError`] with [`MerkleError::ConflictingRoots`] if the code
    /// tree root does not equal `code_tree_root`.
    pub(crate) async fn get_code_witnesses(
        &self,
        code_tree_root: CodeTreeRoot,
        procedure_roots: Vec<ProcedureRoot>,
    ) -> Result<Vec<CodeWitness>, StoreError> {
        let (code_tree, _) = self.get_code_tree_with_epoch().await?;
        check_code_tree_root(code_tree_root, code_tree.root())?;
        Ok(procedure_roots
            .iter()
            .map(|procedure_root| code_tree.open(procedure_root))
            .collect())
    }

    /// Returns the root of the code tree.
    pub(crate) async fn get_code_tree_root(&self) -> Result<CodeTreeRoot, StoreError> {
        Ok(self.get_code_tree_with_epoch().await?.0.root())
    }

    // HELPERS
    // --------------------------------------------------------------------------------------------

    /// Returns the code tree and import epoch, from the cache when both the procedure count and
    /// import epoch match, and otherwise after rebuilding the cache from the registry.
    ///
    /// Callers use the tree and drop it before their next `await`. A sync that runs while a
    /// caller still holds the tree copies it before changing it.
    async fn get_code_tree_with_epoch(&self) -> Result<(Arc<CodeTree>, String), StoreError> {
        if self.code_tree.read().is_some() {
            let promise = idxdb_get_code_tree_stamp(self.db_id());
            let stamp: CodeTreeStamp = await_js(promise, "failed to read code tree stamp").await?;
            // The store might have been updated by a different writer (e.g. the Web Worker or an
            // importStore call with the same procedure count), so verify count and epoch.
            if let Some((code_tree, epoch)) = self.code_tree.read().as_ref()
                && code_tree.num_procedures() == stamp.count
                && *epoch == stamp.epoch
            {
                return Ok((Arc::clone(code_tree), epoch.clone()));
            }
        }

        let (code_tree, epoch) = self.build_code_tree().await?;
        let code_tree = Arc::new(code_tree);
        *self.code_tree.write() = Some((Arc::clone(&code_tree), epoch.clone()));
        Ok((code_tree, epoch))
    }

    /// Publishes a prepared code tree update after the sync write commits. If another sync or
    /// import replaced the cache in the meantime, clears the cache so the next read rebuilds.
    pub(crate) fn commit_prepared_code_registry_update(
        &self,
        pending: Option<PendingCodeTreeUpdate>,
    ) {
        let Some(pending) = pending else {
            return;
        };
        let mut cached = self.code_tree.write();
        if matches!(
            cached.as_ref(),
            Some((tree, epoch)) if Arc::ptr_eq(tree, &pending.base) && *epoch == pending.epoch
        ) {
            *cached = Some((pending.updated, pending.epoch));
        } else {
            *cached = None;
        }
    }

    /// Builds the code tree and reads its import epoch from one `IndexedDB` snapshot.
    async fn build_code_tree(&self) -> Result<(CodeTree, String), StoreError> {
        let promise = idxdb_get_code_tree_state(self.db_id());
        let state: CodeTreeState = await_js(promise, "failed to get code tree state").await?;
        let procedure_roots = state
            .roots
            .iter()
            .map(|root| Ok(ProcedureRoot::from_raw(Word::try_from(root.as_str())?)))
            .collect::<Result<Vec<_>, StoreError>>()?;
        let tree = CodeTree::with_entries(procedure_roots).map_err(|err| {
            StoreError::DatabaseError(format!("failed to build the code tree: {err}"))
        })?;
        Ok((tree, state.epoch))
    }
}

/// Returns [`MerkleError::ConflictingRoots`] if the code tree root is not the expected one.
fn check_code_tree_root(expected: CodeTreeRoot, actual: CodeTreeRoot) -> Result<(), StoreError> {
    if actual == expected {
        return Ok(());
    }
    Err(StoreError::MerkleStoreError(MerkleError::ConflictingRoots {
        expected_root: expected.as_word(),
        actual_root: actual.as_word(),
    }))
}
