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

mod js_bindings;
mod models;

use js_bindings::{idxdb_get_procedure, idxdb_get_procedure_count, idxdb_get_procedure_roots};
use models::CodeForestIdxdbObject;

use crate::IdxdbStore;
use crate::promise::await_js;
use crate::sync::JsCodeForest;

impl IdxdbStore {
    /// Prepares the code that a sync adds to the code registry: verifies that the code tree has
    /// the root that the update expects once it holds the procedure roots of the update, and
    /// serializes the MAST forests for the sync transaction, which writes them.
    ///
    /// Returns the forests to write and the procedure roots to pass to
    /// [`Self::add_to_cached_code_tree`] after the write landed. A forest without procedures is
    /// skipped.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError::MerkleStoreError`] with [`MerkleError::ConflictingRoots`] if the
    /// resulting code tree root does not equal the code tree root of the update.
    pub(crate) async fn prepare_code_registry_update(
        &self,
        update: &CodeRegistryUpdate,
    ) -> Result<(Vec<JsCodeForest>, Vec<ProcedureRoot>), StoreError> {
        let procedure_roots = procedure_roots_of(update.code().iter().map(AsRef::as_ref));

        let mut code_tree = self.get_code_tree().await?;
        if !procedure_roots.is_empty() {
            let updated = Arc::make_mut(&mut code_tree);
            for procedure_root in &procedure_roots {
                updated.insert(*procedure_root).map_err(|err| {
                    StoreError::DatabaseError(format!("failed to update the code tree: {err}"))
                })?;
            }
        }
        check_code_tree_root(update.code_tree_root(), code_tree.root())?;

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
        Ok((forests, procedure_roots))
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
        let code_tree = self.get_code_tree().await?;
        check_code_tree_root(code_tree_root, code_tree.root())?;
        Ok(procedure_roots
            .iter()
            .map(|procedure_root| code_tree.open(procedure_root))
            .collect())
    }

    /// Returns the root of the code tree.
    pub(crate) async fn get_code_tree_root(&self) -> Result<CodeTreeRoot, StoreError> {
        Ok(self.get_code_tree().await?.root())
    }

    // HELPERS
    // --------------------------------------------------------------------------------------------

    /// Returns the code tree, from the cache when it is current, and otherwise after rebuilding
    /// the cache from the registry.
    ///
    /// Callers use the tree and drop it before their next `await`. A sync that runs while a
    /// caller still holds the tree copies it before changing it.
    async fn get_code_tree(&self) -> Result<Arc<CodeTree>, StoreError> {
        if self.code_tree.read().is_some() {
            let promise = idxdb_get_procedure_count(self.db_id());
            let stored_procedures_count: usize =
                await_js(promise, "failed to count code registry procedures").await?;
            // The store might have been updated by a different writer (e.g. the Web Worker),
            // so we make sure the cache is up to date before returning it.
            if let Some(code_tree) = self.code_tree.read().as_ref()
                && code_tree.num_procedures() == stored_procedures_count
            {
                return Ok(Arc::clone(code_tree));
            }
        }

        let code_tree = Arc::new(self.build_code_tree().await?);
        *self.code_tree.write() = Some(Arc::clone(&code_tree));
        Ok(code_tree)
    }

    /// Adds procedure roots that were just stored to the cached code tree, if there is one. If the
    /// tree rejects a procedure root, the cache is dropped, and the next read rebuilds it.
    pub(crate) fn add_to_cached_code_tree(&self, procedure_roots: Vec<ProcedureRoot>) {
        if procedure_roots.is_empty() {
            return;
        }
        let mut cached = self.code_tree.write();
        let Some(code_tree) = cached.as_mut() else {
            return;
        };
        let code_tree = Arc::make_mut(code_tree);
        let added = procedure_roots
            .into_iter()
            .try_for_each(|procedure_root| code_tree.insert(procedure_root).map(|_| ()));
        if added.is_err() {
            *cached = None;
        }
    }

    /// Builds the code tree from the procedure roots of the code registry.
    async fn build_code_tree(&self) -> Result<CodeTree, StoreError> {
        let promise = idxdb_get_procedure_roots(self.db_id());
        let procedure_roots: Vec<String> =
            await_js(promise, "failed to get code registry procedure roots").await?;
        let procedure_roots = procedure_roots
            .iter()
            .map(|root| Ok(ProcedureRoot::from_raw(Word::try_from(root.as_str())?)))
            .collect::<Result<Vec<_>, StoreError>>()?;
        CodeTree::with_entries(procedure_roots).map_err(|err| {
            StoreError::DatabaseError(format!("failed to build the code tree: {err}"))
        })
    }
}

/// Returns the procedure roots of the MAST forests.
fn procedure_roots_of<'a>(forests: impl Iterator<Item = &'a MastForest>) -> Vec<ProcedureRoot> {
    forests
        .flat_map(MastForest::local_procedure_digests)
        .map(ProcedureRoot::from_raw)
        .collect()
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
