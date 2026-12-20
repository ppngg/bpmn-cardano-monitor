import { Buffer } from "buffer";

Object.assign(globalThis, {
  Buffer,
  global: globalThis,
  process: { env: {}, browser: true, version: "" },
});

const result = document.querySelector<HTMLPreElement>("#result")!;

export {};

try {
  const [wallet, gateway, koios, contractModule] = await Promise.all([
    import("./wallet"),
    import("../chain/cardano"),
    import("./koios"),
    import("./contract"),
  ]);
  const contract = contractModule.deriveProcessContract({
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: { address: "addr_test1_diagnostic", amount: [{ unit: "lovelace", quantity: "5000000" }] },
  });
  const client = new koios.BrowserKoiosClient();
  const stateUtxos = await client.fetchAddressUTxOs(contract.scriptAddress, contract.tokenUnit);
  result.textContent = JSON.stringify({
    ok: true,
    wallet: typeof wallet.connectPreviewWallet,
    gateway: typeof gateway.CardanoGateway,
    koios: typeof koios.BrowserKoiosClient,
    query: "ok",
    stateUtxos: stateUtxos.length,
  });
} catch (error) {
  result.textContent = JSON.stringify({ ok: false, error: String(error) });
}
