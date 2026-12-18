import { createContext, useContext } from "react";

interface LocalStoreContextValue {
  clientLocalStoreName: string | null;
  isLocalStorePending: boolean;
}

export const LocalStoreContext = createContext<LocalStoreContextValue>({
  clientLocalStoreName: null,
  isLocalStorePending: false,
});

export function useLocalStoreContext(): LocalStoreContextValue {
  return useContext(LocalStoreContext);
}
