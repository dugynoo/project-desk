// Overí hotové macOS balíky pred zverejnením vydania: .app vybalený z DMG aj z updater
// archívu musí prejsť `codesign --verify --strict` a podpis updatera musí patriť
// presne tomuto archívu (verejný kľúč z tauri.conf.json). S MACOS_NOTARIZED=1 (Developer ID
// build) musí appku prijať aj Gatekeeper a mať pripnutý notarizačný lístok.
// Použitie: node scripts/verify-macos-bundle.mjs src-tauri/target/<triple>/release/bundle
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const APP = "Project Desk.app";

/** Overí minisign podpis (formát Tauri updatera, oba súbory base64) obsahu súboru. */
export function verifyUpdaterSignature(data, signatureBase64, pubkeyBase64) {
  const keyLines = Buffer.from(pubkeyBase64, "base64").toString("utf8").trim().split("\n");
  const key = Buffer.from(keyLines[1], "base64");
  const [, sigLine, trustedLine, globalLine] =
    Buffer.from(signatureBase64, "base64").toString("utf8").trim().split("\n");
  const sig = Buffer.from(sigLine, "base64");
  const algorithm = sig.subarray(0, 2).toString("latin1");
  if (key.length !== 42 || sig.length !== 74) throw new Error("malformed updater key or signature");
  if (!sig.subarray(2, 10).equals(key.subarray(2, 10))) throw new Error("updater signature was made by a different key");
  // "ED" podpisuje BLAKE2b-512 hash súboru (tak podpisuje Tauri), "Ed" priamo obsah.
  const message = algorithm === "ED" ? createHash("blake2b512").update(data).digest()
    : algorithm === "Ed" ? data : null;
  if (!message) throw new Error(`unsupported updater signature algorithm ${algorithm}`);
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url") }, format: "jwk" });
  const signature = sig.subarray(10);
  if (!verify(null, message, publicKey, signature)) throw new Error("updater signature does not match the archive");
  const trusted = trustedLine.replace(/^trusted comment: /, "");
  if (!verify(null, Buffer.concat([signature, Buffer.from(trusted)]), publicKey, Buffer.from(globalLine, "base64"))) {
    throw new Error("updater signature trusted comment was altered");
  }
}

function only(dir, suffix) {
  const names = readdirSync(dir).filter(name => name.endsWith(suffix));
  if (names.length !== 1) throw new Error(`expected one *${suffix} in ${dir}, found ${names.length}`);
  return join(dir, names[0]);
}

const run = (command, args) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function check(source, what, command, args) {
  try {
    run(command, args);
  } catch (error) {
    throw new Error(`${source}: ${what} failed\n${error.stderr || error.message}`);
  }
}

function verifyApp(app, source, notarized) {
  check(source, "codesign --verify --strict", "codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  console.log(`${source}: ${APP} has a valid signature`);
  if (!notarized) return;
  check(source, "Gatekeeper assessment", "spctl", ["--assess", "--type", "execute", "--verbose=2", app]);
  check(source, "notarization ticket", "xcrun", ["stapler", "validate", app]);
  console.log(`${source}: ${APP} is notarized and accepted by Gatekeeper`);
}

export function verifyMacosBundle(bundleDir, pubkey, notarized = false) {
  const archive = only(join(bundleDir, "macos"), ".app.tar.gz");
  verifyUpdaterSignature(readFileSync(archive), readFileSync(`${archive}.sig`, "utf8"), pubkey);
  console.log(`${archive}: updater signature matches`);

  const work = mkdtempSync(join(tmpdir(), "verify-macos-"));
  try {
    const extracted = join(work, "archive");
    mkdirSync(extracted);
    run("tar", ["-xzf", archive, "-C", extracted]);
    verifyApp(join(extracted, APP), archive, notarized);

    const dmg = only(join(bundleDir, "dmg"), ".dmg");
    const mount = join(work, "dmg");
    run("hdiutil", ["attach", dmg, "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount]);
    try {
      verifyApp(join(mount, APP), dmg, notarized);
    } finally {
      run("hdiutil", ["detach", mount, "-force"]);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const bundleDir = process.argv[2];
  if (!bundleDir) throw new Error("usage: node scripts/verify-macos-bundle.mjs <bundle directory>");
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  verifyMacosBundle(bundleDir, config.plugins.updater.pubkey, process.env.MACOS_NOTARIZED === "1");
}
