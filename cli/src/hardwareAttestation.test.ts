import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { assertIntelQuote, assertNvidiaGpu } from "./confidential/hardware";
import fixture from "./fixtures/near-attestation.json";

// A real NEAR report and Intel's collateral for it, served as Intel serves them.
const { attestation, collateral, capturedAt } = fixture;
const realFetch = globalThis.fetch;
const realNow = Date.now;
let qeIdentity: string;
let tcbInfo: string;
let nvidiaResult: unknown;

beforeEach(() => {
  qeIdentity = collateral.qe_identity;
  tcbInfo = collateral.tcb_info;
  nvidiaResult = true;
  Date.now = () => capturedAt * 1000;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    const der = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
    if (url.includes("/pckcrl?")) return new Response(der(collateral.pck_crl), { headers: { "SGX-PCK-CRL-Issuer-Chain": encodeURIComponent(collateral.pck_crl_issuer_chain) } });
    if (url.includes("/tcb?")) return new Response(`{"tcbInfo":${tcbInfo},"signature":"${collateral.tcb_info_signature}"}`, { headers: { "TCB-Info-Issuer-Chain": encodeURIComponent(collateral.tcb_info_issuer_chain) } });
    if (url.includes("/qe/identity")) return new Response(`{"enclaveIdentity":${qeIdentity},"signature":"${collateral.qe_identity_signature}"}`, { headers: { "SGX-Enclave-Identity-Issuer-Chain": encodeURIComponent(collateral.qe_identity_issuer_chain) } });
    if (url.endsWith("/IntelSGXRootCA.der")) return new Response(der(collateral.root_ca_crl));
    if (url === "https://nras.attestation.nvidia.com/v3/attest/gpu") {
      const claims = Buffer.from(JSON.stringify({ "x-nvidia-overall-att-result": nvidiaResult })).toString("base64url");
      return Response.json([["JWT", `e30.${claims}.sig`], {}]);
    }
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
});

test("a genuine Intel quote is accepted", async () => {
  await assertIntelQuote(attestation);
});

test("a forged QE identity is refused (CVE-2026-22696)", async () => {
  qeIdentity = qeIdentity.replace(/"mrsigner":"[0-9A-F]{64}"/i, `"mrsigner":"${"AB".repeat(32)}"`);
  assert.notEqual(qeIdentity, collateral.qe_identity);
  await assert.rejects(assertIntelQuote(attestation), /qe_identity/i);
});

test("changed TCB info is refused", async () => {
  tcbInfo = tcbInfo.replace('"tcbStatus":"OutOfDate"', '"tcbStatus":"UpToDate"');
  assert.notEqual(tcbInfo, collateral.tcb_info);
  await assert.rejects(assertIntelQuote(attestation));
});

test("a changed quote is refused", async () => {
  const quote = attestation.intel_quote;
  const at = quote.length > 1200 ? 1100 : 200;
  const changed = quote.slice(0, at) + (quote[at] === "0" ? "1" : "0") + quote.slice(at + 1);
  await assert.rejects(assertIntelQuote({ ...attestation, intel_quote: changed }));
});

test("a genuine quote does not vouch for another signing address or nonce", async () => {
  await assert.rejects(assertIntelQuote({ ...attestation, signing_address: `0x${"11".repeat(20)}` }), /signing address mismatch/);
  await assert.rejects(assertIntelQuote({ ...attestation, request_nonce: "22".repeat(32) }), /nonce mismatch/);
  await assert.rejects(assertIntelQuote({ ...attestation, intel_quote: undefined }), /invalid hex/);
});

test("expired collateral is refused", async () => {
  Date.now = () => (capturedAt + 400 * 86_400) * 1000;
  await assert.rejects(assertIntelQuote(attestation));
});

test("a failed collateral download says so, so that it is retried", async () => {
  globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
  await assert.rejects(assertIntelQuote(attestation), /Failed to get collateral/);
});

test("NVIDIA must accept the GPU evidence", async () => {
  await assertNvidiaGpu(attestation);
  for (const result of [false, "true", undefined]) {
    nvidiaResult = result;
    await assert.rejects(assertNvidiaGpu(attestation), /Failed to verify Nvidia GPU/);
  }
});
