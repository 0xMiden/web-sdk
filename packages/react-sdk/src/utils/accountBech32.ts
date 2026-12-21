import {
  Account,
  AccountId,
  AccountInterface,
  Address,
  NetworkId,
} from "@miden-sdk/miden-sdk";
import { useMidenStore } from "../store/MidenStore";
import { freeLive, parseAccountId } from "./accountParsing";
import { resolveNetworkName } from "./network";

type AccountPrototype = {
  bech32id?: () => string;
};

// `config.network` wins; else the endpoint of the provider's client names the
// network, and an endpoint naming none is mainnet. `null` means no client yet or
// a mock client; callers then show the raw account id rather than a guess.
const resolveNetworkId = (): NetworkId | null => {
  const { client, config } = useMidenStore.getState();
  const name = resolveNetworkName(client?.endpoint(), config.network);
  if (!name) {
    return null;
  }
  return NetworkId[name]();
};

const toBech32FromAccountId = (id: AccountId): string => {
  const networkId = resolveNetworkId();
  if (!networkId) {
    return id.toString();
  }

  try {
    try {
      const address = Address.fromAccountId(id, "BasicWallet");
      try {
        return address.toBech32(networkId);
      } finally {
        freeLive(address);
      }
    } catch {
      // Fall through to AccountId conversion or string fallback.
    }

    try {
      const maybeBech32 = id.toBech32?.(
        networkId,
        AccountInterface.BasicWallet
      );
      if (typeof maybeBech32 === "string") {
        return maybeBech32;
      }
    } catch {
      // Fall through to string fallback.
    }

    return id.toString();
  } finally {
    freeLive(networkId);
  }
};

const defineBech32 = (target: AccountPrototype | Account): boolean => {
  try {
    Object.defineProperty(target, "bech32id", {
      value: function bech32id() {
        try {
          const id = this.id?.();
          if (id) {
            return toBech32FromAccountId(id);
          }
        } catch {
          // Fall through to string-based conversion.
        }

        const fallback =
          typeof this.toString === "function" ? this.toString() : "";
        return fallback ? toBech32AccountId(fallback) : "";
      },
    });
    return true;
  } catch {
    return false;
  }
};

export const installAccountBech32 = () => {
  const proto = Account.prototype as AccountPrototype;
  if (proto.bech32id) {
    return;
  }

  defineBech32(proto);
};

export const ensureAccountBech32 = (account?: Account | null) => {
  if (!account) {
    return;
  }

  if (typeof (account as AccountPrototype).bech32id === "function") {
    return;
  }

  const proto = Object.getPrototypeOf(account) as AccountPrototype | null;
  if (proto?.bech32id) {
    return;
  }

  if (proto && defineBech32(proto)) {
    return;
  }

  defineBech32(account as unknown as AccountPrototype);
};

export const toBech32AccountId = (accountId: string): string => {
  try {
    const id = parseAccountId(accountId);
    return toBech32FromAccountId(id);
  } catch {
    return accountId;
  }
};
