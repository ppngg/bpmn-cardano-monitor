// Confirmation policy (thesis guide 10.7). A transition's depth is the number of blocks from
// its block to the chain tip, its own block included. Ouroboros cannot roll back more than the
// security parameter k blocks, so a transition deeper than k is immutable. Below that, the
// projection treats it as confirmed from CONFIRMATION_DEPTH blocks, and as only included before.

export const DEFAULT_CONFIRMATION_DEPTH = { preview: 10, devkit: 3 };

export function confirmationDepth(network) {
  const configured = Number(process.env.CONFIRMATION_DEPTH);
  if (Number.isInteger(configured) && configured > 0) return configured;
  return DEFAULT_CONFIRMATION_DEPTH[network] ?? 10;
}

/** @returns {{ depth: number | null, confirmation: "included" | "confirmed" | "immutable" | "unknown" }} */
export function depthOf(network, blockHeight, tipHeight, securityParam) {
  if (tipHeight == null || blockHeight == null) return { depth: null, confirmation: "unknown" };
  const depth = Math.max(0, tipHeight - blockHeight + 1);
  if (securityParam != null && depth > securityParam) return { depth, confirmation: "immutable" };
  return { depth, confirmation: depth >= confirmationDepth(network) ? "confirmed" : "included" };
}
