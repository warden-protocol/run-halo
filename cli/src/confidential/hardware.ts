// Checks a NEAR model attestation: Intel's quote (with its QE identity, see
// CVE-2026-22696) and NVIDIA's result.
import { getCollateral, INTEL_PCS_URL, QuoteVerifier } from "@phala/dcap-qvl";

const NVIDIA_VERIFIER_URL = "https://nras.attestation.nvidia.com/v3/attest/gpu";

export interface HardwareAttestation {
  signing_address?: string;
  intel_quote?: string;
  nvidia_payload?: string;
  request_nonce?: string;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, "");
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) throw new Error("invalid hex in attestation");
  return Uint8Array.from(clean.match(/../g)!, (byte) => parseInt(byte, 16));
}

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

/** Throws unless Intel vouches for the quote and it was made for this signing address and nonce. */
export async function assertIntelQuote(attestation: HardwareAttestation): Promise<void> {
  const quote = hexToBytes(attestation.intel_quote || "");
  let collateral: Awaited<ReturnType<typeof getCollateral>>;
  try {
    collateral = await getCollateral(INTEL_PCS_URL, quote);
  } catch (error) {
    throw new Error(`Failed to get collateral: ${error instanceof Error ? error.message : String(error)}`);
  }
  const verified = QuoteVerifier.newProd().verify(quote, collateral, Math.floor(Date.now() / 1000));
  if (verified.status !== "UpToDate") throw new Error(`Intel quote not verified: TCB status ${verified.status}`);
  const report = verified.report.asTd10();
  if (!report) throw new Error("Intel quote not verified: not a TDX quote");

  // Report data: the signing address padded with zeros to 32 bytes, then the nonce.
  const address = new Uint8Array(32);
  const signer = hexToBytes(attestation.signing_address || "");
  if (signer.length !== 20) throw new Error("invalid signing address in attestation");
  address.set(signer);
  if (!equal(report.reportData.slice(0, 32), address)) throw new Error("signing address mismatch in Intel quote");
  if (!equal(report.reportData.slice(32), hexToBytes(attestation.request_nonce || ""))) {
    throw new Error("request nonce mismatch in Intel quote");
  }
}

/** Throws unless NVIDIA's service accepts the GPU evidence. */
export async function assertNvidiaGpu(attestation: HardwareAttestation): Promise<void> {
  const response = await fetch(NVIDIA_VERIFIER_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: attestation.nvidia_payload || "",
  });
  if (!response.ok) throw new Error(`Verify Nvidia GPU failed with status code ${response.status}`);
  const token = ((await response.json()) as [[string, string]])[0][1];
  const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const claims = JSON.parse(atob(payload)) as Record<string, unknown>;
  if (claims["x-nvidia-overall-att-result"] !== true) throw new Error("Failed to verify Nvidia GPU");
}
