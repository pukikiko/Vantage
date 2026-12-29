// Worker-compatible base64 + AES-CBC helpers (Web Crypto instead of node:crypto).

export function base64ToBinary(value: string): string {
  const cleaned = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = cleaned + "=".repeat((4 - (cleaned.length % 4)) % 4);
  return atob(padded);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = base64ToBinary(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToText(value: string): string {
  return new TextDecoder("utf-8").decode(base64ToBytes(value));
}

function aesAlgorithm(keyLength: number): string {
  if (keyLength === 16) return "AES-CBC";
  if (keyLength === 24) return "AES-CBC";
  if (keyLength === 32) return "AES-CBC";
  throw new Error(`unsupported AES key length ${keyLength}`);
}

export async function aesCbcDecrypt(cipherB64: string, keyB64: string, ivB64: string): Promise<string> {
  const ciphertext = base64ToBytes(cipherB64);
  const keyBytes = base64ToBytes(keyB64);
  const iv = base64ToBytes(ivB64);
  const algorithm = aesAlgorithm(keyBytes.length);
  const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: algorithm }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: algorithm, iv: iv as BufferSource }, key, ciphertext as BufferSource);
  return new TextDecoder("utf-8").decode(plain);
}
