import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { verifyUpdaterSignature } from "./verify-macos-bundle.mjs";

const b64 = text => Buffer.from(text).toString("base64");

// Kľúč a podpis vo formáte minisign, ako ich zapisuje Tauri (prehashed "ED").
function signer(keyId = Buffer.alloc(8, 7)) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const pubkey = b64(`untrusted comment: test key\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`);
  const signFile = (data, trusted = "timestamp:1\tfile:Project Desk.app.tar.gz") => {
    const sig = sign(null, createHash("blake2b512").update(data).digest(), privateKey);
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
    return b64(`untrusted comment: test\n${Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64")}\n`
      + `trusted comment: ${trusted}\n${global.toString("base64")}\n`);
  };
  return { pubkey, signFile };
}

test("updater signature must belong to the exact final archive and key", () => {
  const { pubkey, signFile } = signer();
  const archive = Buffer.from("final archive");
  const signature = signFile(archive);
  verifyUpdaterSignature(archive, signature, pubkey);

  assert.throws(() => verifyUpdaterSignature(Buffer.from("rebuilt archive"), signature, pubkey), /does not match/);
  assert.throws(() => verifyUpdaterSignature(archive, signer().signFile(archive), pubkey), /does not match/);
  assert.throws(() => verifyUpdaterSignature(archive, signer(Buffer.alloc(8, 1)).signFile(archive), pubkey), /different key/);
  const altered = b64(Buffer.from(signature, "base64").toString().replace("timestamp:1", "timestamp:2"));
  assert.throws(() => verifyUpdaterSignature(archive, altered, pubkey), /trusted comment/);
});
