import { useCallback, useState } from "react";
import { importStore as sdkImportStore } from "@miden-sdk/miden-sdk";
import { useMiden } from "../context/MidenProvider";

export interface ImportStoreOptions {
  /** Skip auto-sync after import. Default: false */
  skipSync?: boolean;
}

export interface UseImportStoreResult {
  /** Import a previously exported store dump */
  importStore: (
    storeDump: string,
    storeName: string,
    options?: ImportStoreOptions
  ) => Promise<void>;
  /** Whether the import is in progress */
  isImporting: boolean;
  /** Error if import failed */
  error: Error | null;
  /** Reset the hook state */
  reset: () => void;
}

/**
 * Hook to import a previously exported IndexedDB store for restore.
 *
 * The import fails, leaving the store unchanged and setting `error`, for a dump exported before
 * protocol 1.0 (missing the `protocolV1` stamp), with no client version stamp, or one exported by
 * a client older than 0.17.0 or newer than the running one.
 *
 * @deprecated Keep a separate store per signer (an external signer sets its `storeName`), or restore
 * only the state you need through the typed APIs (`useImportNote`, `useImportAccount`).
 *
 * @example
 * ```tsx
 * function RestoreButton({ snapshot }: { snapshot: string }) {
 *   const { importStore, isImporting, error } = useImportStore();
 *
 *   const handleRestore = async () => {
 *     await importStore(snapshot, 'RestoredStore');
 *     // Store has been restored — sync or reload
 *   };
 *
 *   return (
 *     <button onClick={handleRestore} disabled={isImporting}>
 *       {isImporting ? 'Restoring...' : 'Restore Wallet'}
 *     </button>
 *   );
 * }
 * ```
 */
export function useImportStore(): UseImportStoreResult {
  const { client, isReady, runExclusive, sync } = useMiden();

  const [isImporting, setIsImporting] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const importStore = useCallback(
    async (
      storeDump: string,
      storeName: string,
      options?: ImportStoreOptions
    ): Promise<void> => {
      if (!client || !isReady) {
        throw new Error("Miden client is not ready");
      }

      setIsImporting(true);
      setError(null);

      try {
        await runExclusive(() => sdkImportStore(storeName, storeDump));
        if (!options?.skipSync) {
          await sync();
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setError(error);
        throw error;
      } finally {
        setIsImporting(false);
      }
    },
    [client, isReady, runExclusive, sync]
  );

  const reset = useCallback(() => {
    setIsImporting(false);
    setError(null);
  }, []);

  return {
    importStore,
    isImporting,
    error,
    reset,
  };
}
