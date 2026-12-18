---
title: Local workspace stores
---

# Local workspace stores

Give each workspace its own local store when it has its own accounts, keys, and
notes. Pass a stable name through `MidenConfig.storeName`.

```tsx
import { MidenProvider } from "@miden-sdk/react";

const config = { rpcUrl: "testnet", storeName: "workspace-alice" } as const;

export function App() {
  return (
    <MidenProvider config={config}>
      <Workspace />
    </MidenProvider>
  );
}
```

Omit `storeName` to use the default local store. A connected external signer
selects its own store. For a named local store, `useSessionAccount` restores the
session associated with that store.

## Switch workspaces

1. Stop work that uses the outgoing workspace client.
2. Unmount its provider and call `terminate()` on that client.
3. Mount the provider with the incoming workspace's store name.

The application owns termination for any client the provider handed out. Follow
the same shutdown steps before reopening or deleting a workspace store.
