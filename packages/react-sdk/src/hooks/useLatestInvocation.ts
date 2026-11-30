import { useCallback, useRef } from "react";

// A newer call or reset invalidates older state updates while their work finishes.
export function useLatestInvocation(): {
  begin: () => number;
  current: (epoch: number) => boolean;
} {
  const epochRef = useRef(0);

  const begin = useCallback(() => {
    epochRef.current += 1;
    return epochRef.current;
  }, []);

  const current = useCallback(
    (epoch: number) => epochRef.current === epoch,
    []
  );

  return { begin, current };
}
