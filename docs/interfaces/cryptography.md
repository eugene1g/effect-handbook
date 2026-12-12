# Cryptography

`effect/crypto` splits cryptography into one service per job. A checksum needs only `Digest`; a login handler can depend on `Password` without choosing a key derivation algorithm. Each is a `Context.Service`, so the entrypoint chooses the implementation and tests can replace just the capabilities they exercise. `KeyFormat` is a set of functions, not a service. [`effect/jose`](#jose-tokens-and-keys) builds JSON Web Keys, signatures, encryption, and tokens on these primitives.

Choose by the job, not by the algorithm:

| You need | Use | Not |
| --- | --- | --- |
| Random bytes, UUIDs, ULIDs, dice rolls, shuffles that must not be guessable | [`SecureRandom`](#securerandom) | `effect/Random`, which is seedable and not secure |
| A checksum, content hash, or pseudonymous lookup key | [`Digest`](#digest) | a MAC, unless a secret is involved |
| Proof that a message came from someone holding a shared secret (webhooks, signed cookies) | [`Mac`](#mac) | comparing digests with `===` |
| Encrypt data so tampering is detected | [`Aead`](#aead) | [`Cipher`](#cipher) |
| A protocol that pairs AES-CTR or AES-CBC with its own MAC | [`Cipher`](#cipher) | — |
| Store and check user login passwords | [`Password`](#password) | a bare `Kdf` call with a salt and cost you must store yourself; a fast `Digest` |
| Turn a password or shared secret into key bytes | [`Kdf`](#kdf) | using the secret as a key directly |
| Public-key signatures (release signing, custom protocols), including post-quantum ML-DSA | [`Signature`](#signature) | hand-built JWS; use [`Jws`](#jws) |
| Issue or verify JWTs (access tokens, ID tokens, session tokens) | [`Jwt`](#jwt) | `decodeUnverified` for any authorization decision |
| Verify tokens against an identity provider's JWKS endpoint | [`Jwks.layerRemote`](#jwks) with `Jwt.verifyWithKeySet` | fetching the key set by hand per request |
| Two parties agreeing on a secret (ECDH, X25519) | [`KeyAgreement`](#keyagreement), then `Kdf` | — |
| Encrypting a key with another key | [`KeyWrap`](#keywrap) | `Aead` over exported key bytes |
| PEM, SPKI, PKCS#8, or JWK in and out | [`KeyFormat`](#keyformat) | hand-written DER parsing |

Every module is unstable. Keys are opaque values: they print only their algorithm, compare by reference, and carry their algorithm in their type, so passing an Ed25519 key where an ECDSA key is expected is a type error.

**Providing the services.** `NodeServices.layer`, `BunServices.layer`, and `DenoServices.layer` do **not** include crypto. Each host below provides individual layers and a combined `layer` with no requirements. The combined layer supplies nine services: `SecureRandom`, `Digest`, `Mac`, `Aead`, `Cipher`, `Kdf`, `Signature`, `KeyAgreement`, and `KeyWrap`. **It does not supply `Password`**: provide [`Password.layer({ algorithm })`](#password) on top to choose your storage policy.

| Host | Module | Notes |
| --- | --- | --- |
| Node.js | `NodeCrypto` from `@effect/platform-node` | Digests, byte-backed HMAC and ChaCha20-Poly1305 use synchronous `node:crypto`; HMAC `CryptoKey`s stay on WebCrypto. `layerKdf` adds Argon2id (Node.js 24.7+ with OpenSSL 3.2+) |
| Bun | `BunCrypto` from `@effect/platform-bun` | Re-exports `NodeCrypto`; ChaCha20-Poly1305 falls back to the pure TypeScript implementation, and Argon2id needs Bun 1.4 |
| Deno | `DenoCrypto` from `@effect/platform-deno` | The core WebCrypto layers with `SecureRandom` already provided |
| Browser | `BrowserCrypto` from `@effect/platform-browser` | Same as Deno; `crypto.subtle` exists only in secure contexts |

For a portable alternative, the core `layerWebCrypto` layers use the [`WebCrypto`](#webcrypto) reference. `SecureRandom`, `Digest` and `Kdf` have no requirements. The other six need `SecureRandom` at layer construction, even when the program only verifies existing keys. `Layer.provideMerge` below also exposes the random service to the program.

```ts
import { Effect, Layer } from "effect"
import { Digest, Mac, SecureRandom } from "effect/crypto"
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node"

const app = Effect.gen(function*() {
  const random = yield* SecureRandom.SecureRandom
  const digest = yield* Digest.Digest
  return yield* digest.digestHex(Digest.sha256, yield* random.randomBytes(32))
})

// Node entrypoint: platform services and crypto are separate layers.
app.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  NodeRuntime.runMain
)

// Portable alternative: provide Digest and Mac, exposing SecureRandom too.
export const PortableCrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))
```

**Testing.** There is no `TestCrypto` module. Replace the services a test touches with `Layer.mock`, which accepts a partial implementation and makes any unimplemented method die with an `UnimplementedError`. For reproducible random output, build a service with `SecureRandom.make` from a deterministic byte source; Ed25519, ML-DSA, and X25519 key generation, and every family's symmetric `generateKey`, draw from that `SecureRandom`, but ECDSA, ECDH, and RSA keys, and ECDSA, RSA-PSS, and ML-DSA signatures, use WebCrypto's own randomness and cannot be seeded, so test those with round trips such as `verify(sign(data))`.

```ts
import { Effect, Layer } from "effect"
import { SecureRandom } from "effect/crypto"

// Only the method the code under test calls.
export const FixedIds = Layer.mock(SecureRandom.SecureRandom, {
  uuidV4: () => Effect.succeed("00000000-0000-4000-8000-000000000000")
})

// Fresh counter and monotonic ID state per layer build. For tests only.
export const SeededRandom = Layer.sync(SecureRandom.SecureRandom, () => {
  let counter = 0
  return SecureRandom.make((size) => Uint8Array.from({ length: size }, () => (counter++ * 31) & 255))
})
```

**Migration:** `effect/Crypto` and `effect/testing/TestCrypto` were removed. In this table `random` and `digest` are **service instances**, obtained with `yield* SecureRandom.SecureRandom` and `yield* Digest.Digest`, not module namespaces.

| Old `Crypto.Crypto` call | Replacement |
| --- | --- |
| `randomBytes(n)` | `random.randomBytes(n)` — no typed error; a bad size is a defect |
| `randomUUIDv4()` / `randomUUIDv7()` | `random.uuidV4()` / `random.uuidV7()`; the default format is now `"string"` (was `"hex"`), and `{ format: "bytes" }` is unchanged |
| `randomULID` | `random.ulid` (monotonic within a millisecond) |
| `randomIntBetween(min, max, { halfOpen })` | `random.intBetween(min, max, { halfOpen })` |
| `randomShuffle(xs)` | `random.shuffle(xs)` |
| `random`, `randomBetween`, `randomBoolean`, `randomInt`, `nextDoubleUnsafe` | No direct equivalents: use `effect/Random` for non-secret numbers, or derive a bit from `random.randomBytes(1)` |
| `digest("SHA-256", data)` | `digest.digest(Digest.sha256, data)`, or `digest.digestHex` for lowercase hex |
| `Crypto.make(...)` / `TestCrypto.layer(seed)` | `SecureRandom.make(randomBytes)` or `Layer.mock(...)` for the services a test needs |
| `NodeServices.layer` providing `Crypto` | Add `NodeCrypto.layer` (or a single family layer such as `NodeCrypto.layerDigest`) |

Code that passed `Crypto.Crypto` to cluster `SqlMessageStorage` or `SingleRunner` now provides `Digest.Digest`. `EventLogEncryption.layer` requires `Aead`, `Digest`, and `SecureRandom`, not `Signature`; `EventLogEncryption.layerSubtle` supplies all three.

## SecureRandom

`effect/crypto/SecureRandom` — unstable

The `SecureRandom` service generates `randomBytes(size)`, uniform integers with `intBetween(min, max, { halfOpen? })` (exactly uniform, by rejection sampling), Fisher–Yates `shuffle`, `uuidV4()`, `uuidV7()`, and the `ulid` Effect. Every operation has a `never` error channel; a negative size or an empty range dies with a `RangeError`. `uuidV4` and `uuidV7` are functions returning Effects: by default they return the lowercase hyphenated string, and `{ format: "bytes" }` returns the 16 bytes.

UUIDv7 and ULID read the timestamp from `Clock`. Each format has its own monotonic state **per service instance**: within a millisecond IDs keep increasing and a backward clock adjustment does not reset the last timestamp. Use a fresh service as well as `TestClock` for repeatable timelines. There is no cross-instance or cross-worker ordering. Use random bytes, not these ordered IDs, for secrets.

`SecureRandom.make(randomBytes)` builds the service from any byte source, and `layerWebCrypto` uses `getRandomValues` (which also works in insecure browser contexts). `randomBytesUnsafe`, `uuidV4Unsafe`, `uuidV7Unsafe`, and `ulidUnsafe` draw synchronously from `globalThis.crypto` for constructors and model defaults that cannot read a service; a mocked `SecureRandom` does not affect them.

There are no float, boolean, or full-range integer helpers. Insecure random numbers belong to `effect/Random`.

```ts
import { Effect } from "effect"
import { SecureRandom } from "effect/crypto"

export const newGrant = Effect.gen(function*() {
  const random = yield* SecureRandom.SecureRandom
  const grantId = yield* random.uuidV7() // time-ordered primary key
  const exportName = yield* random.ulid // 26 sortable characters for file names
  const token = yield* random.randomBytes(32) // secret material
  const reviewer = yield* random.intBetween(0, 4) // inclusive on both ends
  return { grantId, exportName, token, reviewer }
})
```

## Digest

`effect/crypto/Digest` — unstable

The `Digest` service computes `digest(algorithm, data)` as bytes and `digestHex(algorithm, data)` as lowercase hex. Algorithms are values: `Digest.md5`, `Digest.sha1`, `Digest.sha256`, `Digest.sha384`, and `Digest.sha512`. Output is stable byte for byte, so digests can be persisted. `layerWebCrypto` runs SHA on `crypto.subtle` and MD5 on a vendored pure TypeScript implementation; `NodeCrypto.layerDigest` runs both synchronously on `node:crypto`, which is faster for small inputs.

MD5 and SHA-1 are broken for collision resistance; use them only for compatibility with existing checksums and protocols. A digest of a low-entropy value such as a national ID can be reversed by guessing; use a [`Mac`](#mac) with a server-side key when the input is guessable.

```ts
import { Effect } from "effect"
import { Digest } from "effect/crypto"

export const contentHash = (bytes: Uint8Array) =>
  Effect.gen(function*() {
    const digest = yield* Digest.Digest
    return yield* digest.digestHex(Digest.sha256, bytes)
  })
```

## Mac

`effect/crypto/Mac` — unstable

HMAC with `Mac.hmacSha1`, `hmacSha256`, `hmacSha384`, or `hmacSha512`. The service has `generateKey(algorithm)`, `sign(key, data)`, and `verify(key, tag, data)`, which returns a `boolean` and compares in constant time. Build keys with `Mac.key(algorithm, bytes)` (any non-empty length; an empty key fails with `InvalidKey`) or `Mac.fromCryptoKey` for a non-extractable WebCrypto key, and export with `Mac.toBytes`. `Mac.timingSafeEqual(a, b)` compares fixed-length secrets you computed elsewhere; arrays of different lengths return `false` immediately.

```ts
import { Effect } from "effect"
import { Mac } from "effect/crypto"

declare const webhookSecret: Uint8Array

// Verify a payroll provider's webhook signature.
export const verifyWebhook = (body: Uint8Array, signature: Uint8Array) =>
  Effect.gen(function*() {
    const mac = yield* Mac.Mac
    const key = yield* Mac.key(Mac.hmacSha256, webhookSecret)
    return yield* mac.verify(key, signature, body)
  })
```

Verify exactly the bytes the sender signed, before parsing and re-serializing a webhook. A wrong tag, including a wrong length, gives `false`; an unusable key is an error. `Mac.fromCryptoKey` needs the matching HMAC hash and both `sign` and `verify` usages. A non-extractable key works for these operations but `Mac.toBytes` fails with `NotExtractable`.

**Choose a key schema by the input you have.**

| Input | Schema | Boundary behavior |
| --- | --- | --- |
| An existing key | `Schema.MacKey(algorithm)` | Checks family and algorithm. Declared key schemas forbid both directions of `Schema.toCodecJson`; they do not import bytes. RSA schemas do not enforce the generation modulus length. |
| Raw bytes | `Schema.MacKeyFromBytes(algorithm)` | Accepts `Uint8Array` (base64 under `Config.schema`). An invalid key becomes a schema issue, not a `CryptoError` in the decoder's error channel. |
| A key in a named format | `Schema.SignaturePublicKeyFromFormat(KeyFormat.pem(KeyFormat.spki), Signature.ed25519)` | Decodes asynchronously; use `Schema.decodeUnknownEffect`, even for secret JWK format schemas. Public key export is enabled by default. |

Secret and private key codecs refuse encoding with a `Forbidden` issue unless built with `{ allowEncode: true }`. Opting in does not make a non-extractable key exportable or turn the import-only PKCS#1 and SEC1 formats into writable formats.

## Aead

`effect/crypto/Aead` — unstable

Authenticated encryption with `Aead.aes128Gcm`, `aes256Gcm`, `chacha20Poly1305`, or `xchacha20Poly1305`. The service has `generateKey(algorithm)`, `encrypt(key, plaintext, { nonce, aad? })`, and `decrypt(key, ciphertext, { nonce, aad? })`. Ciphertext is `ciphertext‖tag` with a 16-byte tag. Any tampering with the ciphertext, tag, or additional data fails `decrypt` with a detail-free `DecryptionFailed` reason. `Aead.key` validates the key length (a wrong length fails with `InvalidKey`; AES-192 is not supported), and `Aead.fromCryptoKey` accepts AES-GCM `CryptoKey`s only.

**Never reuse a nonce with the same key.** AES-GCM and ChaCha20-Poly1305 require 12 bytes; XChaCha20-Poly1305 requires 24. Wrong length gives `InvalidArgument` before authentication. For a 12-byte nonce, account for collision risk across all writers using the key, or allocate unique counters across restarts. The example chooses XChaCha20-Poly1305 for random nonces. Both ChaCha variants have pure TypeScript implementations; Node accelerates ChaCha20-Poly1305, not XChaCha20-Poly1305. `Aead.layerWebCryptoWith({ implementations })` accepts overrides for byte-backed keys.

```ts
import { Effect } from "effect"
import { Aead, SecureRandom } from "effect/crypto"

// Import a 32-byte key once. Store the nonce with the ciphertext, not with the key.
export const salaryFiles = (bytes: Uint8Array) => Effect.gen(function*() {
  const key = yield* Aead.key(Aead.xchacha20Poly1305, bytes)
  const aead = yield* Aead.Aead
  const random = yield* SecureRandom.SecureRandom
  const aad = (employeeId: string) => new TextEncoder().encode(employeeId)

  return {
    seal: (employeeId: string, plaintext: Uint8Array) => Effect.gen(function*() {
      const nonce = yield* random.randomBytes(key.algorithm.nonceLength)
      const ciphertext = yield* aead.encrypt(key, plaintext, { nonce, aad: aad(employeeId) })
      return { nonce, ciphertext }
    }),
    // Bind to the expected record ID, not an ID supplied by the encrypted file.
    open: (employeeId: string, nonce: Uint8Array, ciphertext: Uint8Array) =>
      aead.decrypt(key, ciphertext, { nonce, aad: aad(employeeId) })
  }
})
```

## Cipher

`effect/crypto/Cipher` — unstable

`Cipher` has the `generateKey` / `encrypt` / `decrypt` shape of `Aead`, but `{ iv }` must contain exactly 16 bytes (`InvalidArgument` otherwise). Neither mode authenticates the message. Use only for a protocol with independent authentication; for new formats use [`Aead`](#aead).

- AES-CTR (`Cipher.aes128Ctr`, `aes256Ctr`) increments the full 128-bit counter. Counter ranges must not overlap under one key. Damaged ciphertext can decrypt to damaged plaintext without an error.
- AES-CBC (`aes128Cbc`, `aes256Cbc`) uses PKCS#7 padding and needs a fresh unpredictable IV. Bad ciphertext length and bad padding both give `DecryptionFailed`; successful unpadding does not prove authenticity.

## Kdf

`effect/crypto/Kdf` — unstable

The `Kdf` service has one method, `derive(algorithm, secret, { salt, length, info? })`, which returns plain bytes. Turn them into a typed key with the target family's constructor, such as `Aead.key` or `Mac.key`. Algorithms are `Kdf.hkdfSha1` … `hkdfSha512` (or `Kdf.hkdf(Digest.sha256)`), `Kdf.pbkdf2Sha256` (600,000 iterations) or `Kdf.pbkdf2({ hash, iterations })`, and `Kdf.argon2id({ memory?, passes?, parallelism? })`, which defaults to 64 MiB, 3 passes, and 4 lanes.

Use HKDF for high-entropy input such as an agreed secret; only HKDF accepts `info`. For password-derived keys, encode the password consistently and persist the salt, algorithm and costs. Argon2id `memory` is in KiB. `Kdf.layerWebCrypto` returns `Unsupported` for Argon2id; `NodeCrypto.layerKdf` and `BunCrypto.layerKdf` can supply it. **Do not silently switch algorithms when reopening data**: the same password and salt would produce a different key. To store passwords for login, use [`Password`](#password) instead.

```ts
import { Effect } from "effect"
import { Kdf } from "effect/crypto"

// The record format fixes the cost parameters for each version.
export const passwordKey = (version: "argon2-v1" | "pbkdf2-v1", password: string, salt: Uint8Array) =>
  Effect.gen(function*() {
    const kdf = yield* Kdf.Kdf
    const secret = new TextEncoder().encode(password.normalize("NFKC"))
    const algorithm = version === "argon2-v1"
      ? Kdf.argon2id({ memory: 65_536, passes: 3, parallelism: 4 })
      : Kdf.pbkdf2Sha256
    return yield* kdf.derive(algorithm, secret, { salt, length: 32 })
  })
```

## Password

`effect/crypto/Password` — unstable

Password storage as self-describing PHC strings. `Password.layer({ algorithm })` takes `Kdf.argon2id(...)` or a `Kdf.pbkdf2(...)` algorithm (there is no default; `Kdf.argon2id()` and `Kdf.pbkdf2Sha256` carry recommended costs) and requires `Kdf | SecureRandom`. The service has three methods:

| Method | Behavior |
| --- | --- |
| `hash(password)` | Accepts a `string` or `Redacted`; hashes with the configured algorithm, a 16-byte random salt, and a 32-byte output; returns a PHC string such as `$argon2id$v=19$m=65536,t=3,p=4$<salt>$<hash>` |
| `verify(password, stored)` | Reads the algorithm, costs, and salt from `stored`, not the current policy. Wrong password: `false`. Malformed or unknown PHC format: `InvalidArgument`. Recognized algorithm unavailable from the supplied `Kdf`: `Unsupported` |
| `needsRehash(stored)` | `true` when the stored hash uses another algorithm or cost, or a salt or output length other than 16 and 32 bytes; rehash after a successful `verify` |

`Password.decode(phc)` parses Argon2id (`v=19` only) and `pbkdf2-sha1/256/384/512` PHC strings into a `PasswordHash` (`{ algorithm, salt, hash }`) without a service; everything else, including bcrypt, scrypt, and other Argon2 variants, fails with `InvalidArgument`. `Password.encode` formats one back.

```ts
import { Effect, Layer, Redacted } from "effect"
import { Kdf, Password } from "effect/crypto"
import { NodeCrypto } from "@effect/platform-node"

// Verify a login and upgrade an old hash in the same request.
export const login = (password: Redacted.Redacted, stored: string, save: (hash: string) => Effect.Effect<void>) =>
  Effect.gen(function*() {
    const passwords = yield* Password.Password
    if (!(yield* passwords.verify(password, stored))) return false
    if (yield* passwords.needsRehash(stored)) yield* save(yield* passwords.hash(password))
    return true
  })

// Argon2id needs a Kdf layer that provides it (NodeCrypto.layerKdf on Node.js 24.7+).
export const PasswordLive = Password.layer({ algorithm: Kdf.argon2id() }).pipe(
  Layer.provide(NodeCrypto.layer)
)
```

- Passwords are UTF-8 encoded **without** Unicode normalization, as other PHC implementations do; normalize them yourself, consistently at hashing and verification, if users type on different platforms.
- `verify` spends whatever cost the stored string states. Stored hashes are trusted input: for hashes from an untrusted source, `decode` them and check the algorithm and costs first.
- On WebCrypto-only runtimes (`Kdf.layerWebCrypto`, browsers, Deno) Argon2id fails with `Unsupported`; configure PBKDF2 there.

## Signature

`effect/crypto/Signature` — unstable

Check the signature format before connecting two systems. ECDSA uses raw `r‖s`, not ASN.1 DER (64, 96 or 132 bytes for P-256, P-384 and P-521). RSA-PSS defaults `saltLength` to the hash output length in bytes. `verify` returns `false` for a signature mismatch; key or backend failures are `CryptoError`s.

Digital signatures with `Signature.ed25519`, `ecdsaP256` / `ecdsaP384` / `ecdsaP521` (hashed with SHA-256/384/512, as JOSE ES256/384/512), RSA-PSS or RSASSA-PKCS1-v1_5 (`rsaPssSha256`, `rsaPkcs1v15Sha256`, … at 3072 bits, or `Signature.rsaPss({ hash, modulusLength })`), and the post-quantum ML-DSA of FIPS 204 (`Signature.mlDsa44`, `mlDsa65`, `mlDsa87`, with an empty context). The service has `generateKeyPair(algorithm)`, `sign(privateKey, data)`, `verify(publicKey, signature, data)` (a `boolean`), and `publicKeyOf(privateKey)`.

Only Ed25519 and ML-DSA private keys (the 32-byte seed) and Ed25519, uncompressed-point ECDSA, or raw FIPS 204 ML-DSA public keys have raw constructors (`Signature.privateKey`, `Signature.publicKey`); other keys come from `generateKeyPair`, `privateKeyFromCryptoKey` / `publicKeyFromCryptoKey`, or [`KeyFormat`](#keyformat). Ed25519 needs Chrome 137, Firefox 129, or Safari 17 in browsers. ML-DSA needs Node.js 24.7 or Chrome 155; Firefox and Safari lack it, and runtimes without it fail with `Unsupported`. ML-DSA keys and signatures are large (ML-DSA-65: 1952-byte public keys, 3309-byte signatures), and signatures are hedged, so signing the same data twice gives different bytes; JOSE has no ML-DSA algorithm here.

```ts
import { Effect } from "effect"
import { KeyFormat, Signature } from "effect/crypto"

declare const publicKeyPem: string

export const verifyRelease = (artifact: Uint8Array, signature: Uint8Array) =>
  Effect.gen(function*() {
    const signatures = yield* Signature.Signature
    const publicKey = yield* KeyFormat.decodePublic(KeyFormat.pem(KeyFormat.spki), Signature.ed25519, publicKeyPem)
    return yield* signatures.verify(publicKey, signature, artifact)
  })
```

## KeyAgreement

`effect/crypto/KeyAgreement` — unstable

X25519 (`KeyAgreement.x25519`) and ECDH on P-256, P-384, and P-521 (`ecdhP256`, …). The service has `generateKeyPair`, `deriveSharedSecret(privateKey, publicKey)`, and `publicKeyOf`. Widened key types can hide a curve mismatch. The service checks at runtime and reports `InvalidKey` for a mismatch, an invalid peer point, or an all-zero X25519 secret. Authenticate the peer's public key separately; agreement alone does not establish identity. Pass the raw secret through [`Kdf`](#kdf) (HKDF) before using it as a key. X25519 needs Chrome 133, Firefox 130, or Safari 17 in browsers.

```ts
import { Effect } from "effect"
import { Aead, Kdf, KeyAgreement } from "effect/crypto"

export const sessionKey = (
  mine: KeyAgreement.PrivateKey<KeyAgreement.X25519>,
  theirs: KeyAgreement.PublicKey<KeyAgreement.X25519>,
  salt: Uint8Array
) =>
  Effect.gen(function*() {
    const agreement = yield* KeyAgreement.KeyAgreement
    const kdf = yield* Kdf.Kdf
    const shared = yield* agreement.deriveSharedSecret(mine, theirs)
    const bytes = yield* kdf.derive(Kdf.hkdfSha256, shared, {
      salt,
      info: new TextEncoder().encode("payroll-sync v1"),
      length: 32
    })
    return yield* Aead.key(Aead.xchacha20Poly1305, bytes)
  })
```

## KeyWrap

`effect/crypto/KeyWrap` — unstable

Distinguish the key doing the wrapping from the key being wrapped. The wrapping key can be non-extractable. The target must be an exportable symmetric key, or `wrap` fails with `NotExtractable`. The wrapped bytes do not describe the target algorithm: supply it from the protocol when unwrapping.

AES-KW (`KeyWrap.aes128Kw`, `aes256Kw`) and RSA-OAEP (`rsaOaepSha256`, `rsaOaepSha1`, or `KeyWrap.rsaOaep({ hash, modulusLength })`). The service has `generateKey` (AES-KW), `generateKeyPair` (RSA-OAEP), `wrap(wrapKey, key)`, and `unwrap(unwrapKey, algorithm, wrapped)`, which returns a typed key of the given algorithm. `wrap` takes an `Aead`, `Cipher`, `Mac`, or `KeyWrap` key, never raw bytes. AES-KW wraps keys whose length is a multiple of 8 and at least 16 bytes; other lengths fail with `InvalidArgument`. A key-encryption key is the key most worth keeping non-extractable, so in browsers build it with `KeyWrap.fromCryptoKey`.

## KeyFormat

`effect/crypto/KeyFormat` — unstable

Plain functions, not a service, that run on the [`WebCrypto`](#webcrypto) reference and require nothing: `decodePublic(format, algorithm, data)`, `decodePrivate(...)`, `decodeSecret(...)`, and `encode(format, key)`. Formats are `KeyFormat.spki` (public DER), `pkcs8` (private DER), `jwk` (every role except ML-DSA keys, which have no JWK form and fail with `Unsupported`), import-only `pkcs1` (RSA) and `sec1` (EC), and `KeyFormat.pem(format)` for PEM text with 64-column lines. The algorithm decides the family of the result: decoding with `Signature.ecdsaP256` gives a `Signature` key, with `KeyAgreement.ecdhP256` a `KeyAgreement` key. Secret keys are read and written only as JWK.

ML-DSA PKCS#8 containing both the seed and expanded key is reduced to its seed without checking the expanded key. An expanded key alone or an EC private key missing its public point fails with `Unsupported`. Malformed data or a key of another algorithm fails with `InvalidKey`; exporting a non-extractable `CryptoKey` fails with `NotExtractable`.

`KeyFormat.JsonWebKey` is an object type that needs no DOM library. Parse and stringify JSON yourself. `KeyFormat` checks `kty`, `crv` and `alg` when present but **ignores `kid`, `use`, `key_ops` and `ext`**. It writes only key material and identifying `kty` / `crv`. Use [`Jwk`](#jwk) for JOSE usage checks and key IDs. Treat exported private PEM text as secret: `KeyFormat.encode` does not redact the result.

```ts
import { Effect } from "effect"
import { KeyFormat, Signature } from "effect/crypto"

// Publish only the public JWK. Keep the private key in the signing process.
export const newSigningKey = Effect.gen(function*() {
  const signatures = yield* Signature.Signature
  const { privateKey, publicKey } = yield* signatures.generateKeyPair(Signature.ecdsaP256)
  const jwk = yield* KeyFormat.encode(KeyFormat.jwk, publicKey) // { kty: "EC", crv: "P-256", x, y }
  return { publicDocument: { keys: [jwk] }, privateKey }
})
```

## CryptoError

`effect/crypto/CryptoError` — unstable

Typed failures of the crypto primitives use `CryptoError`. Its `module` and `method` name the operation (`"Aead"`, `"decrypt"`); `reason` is `InvalidArgument`, `InvalidKey`, `DecryptionFailed`, `Unsupported`, or `NotExtractable`. Match reasons with `Effect.catchReason("CryptoError", "DecryptionFailed", ...)`, and narrow unknown values with `CryptoError.isCryptoError` / `isCryptoErrorReason`. `SecureRandom` and `Digest` have no typed error channel. Defects such as a missing `crypto.subtle` are not caught by `catchReason`.

`CryptoError` is not itself a schema. For an `HttpApi` or `Rpc` contract, map it to a schema-backed application error at the boundary. Do not reveal which authentication check failed or send backend diagnostics to the caller.

## WebCrypto

`effect/crypto/WebCrypto` — unstable

`WebCrypto.WebCrypto` is a `Context.Reference` to the WebCrypto `Crypto` object (typed as `typeof globalThis.crypto`), defaulting to `globalThis.crypto`. Every `layerWebCrypto`, the `KeyFormat` functions, and key functions that touch `crypto.subtle` (such as `Mac.toBytes` on a `CryptoKey`) read it. `WebCrypto.layer(crypto)` swaps it for a polyfill, a worker's object, or a test double. A `CryptoKey` passed to `fromCryptoKey` must come from that same object. In a browser's insecure context, operations that need `crypto.subtle` die with `crypto.subtle is unavailable`, while layers still build and `SecureRandom` and the pure TypeScript algorithms (MD5, ChaCha20) keep working.

The `fromCryptoKey`, `privateKeyFromCryptoKey`, and `publicKeyFromCryptoKey` constructors of `Aead`, `Cipher`, `KeyAgreement`, `KeyWrap`, `Mac`, and `Signature` accept `WebCrypto.CryptoKey`, a structural type (`algorithm.name`, `extractable`, `type`, `usages`) that keys from both the browser's `crypto.subtle` and Node's `webcrypto` satisfy, so the declarations compile with only `@types/node` or only the DOM library. Satisfying the type proves nothing at runtime: the constructor checks the key's type, algorithm, and usages and fails with `InvalidKey` when they do not fit.

## JOSE: tokens and keys

The `effect/jose` modules implement compact JSON Web Keys, Signatures, Encryption, and Tokens on the services above: HMAC runs on [`Mac`](#mac), asymmetric signatures on [`Signature`](#signature), encryption on [`Aead`](#aead) with IVs from `SecureRandom`, thumbprints on [`Digest`](#digest), and key import and export on [`KeyFormat`](#keyformat). Each function's requirements name only the services it uses (verifying with an HMAC key needs `Mac`, with a public key `Signature`), so provide the same crypto layers as for direct use. Import them from the barrel: `import { Jwk, Jwks, Jwt } from "effect/jose"`.

The algorithm and serialization profile is deliberately small. Extra JSON header fields can be preserved; that does not mean the library interprets their semantics.

| | Allowed |
| --- | --- |
| JWS algorithms | `HS256`, `HS384`, `HS512`; `RS256`/`RS384`/`RS512` (RSASSA-PKCS1-v1_5) and `PS256`/`PS384`/`PS512` (RSA-PSS), RSA keys of at least 2048 bits; `ES256`/`ES384`/`ES512` on P-256/P-384/P-521; `EdDSA` with Ed25519 only |
| JWE | `dir` key management with `A256GCM` content encryption only: no RSA-OAEP, AES key wrap, ECDH-ES, or password-based key management, so both sides share one 32-byte key |
| Serialization | Compact only. Reading a JWS rejects `crit` and `b64`; reading a JWE rejects `crit` and `zip` (`InvalidToken`). Supplying those forbidden fields when writing fails with `InvalidArgument`. |

`alg: "none"` is not an algorithm here. An unsecured token, or a token whose `alg` is not in the table, fails with `InvalidToken` before any key is used, in every function including `Jwt.decodeUnverified`.

- **The key chooses the algorithm.** A key is imported for exactly one algorithm (`Jwk.importPublic(jwk, "ES256")`), signing writes that algorithm into the protected header, and verifying a token whose `alg` differs from the key's fails with `AlgorithmNotAllowed`. An HS256 token is never checked with an RSA public key as the HMAC secret.
- **Key sets require an allow-list.** `Jws.verifyWithKeySet` and `Jwt.verifyWithKeySet` take a non-empty `algorithms` list of asymmetric algorithms. The token's `alg` is checked against it before any key lookup, and an HMAC token never verifies through a key set.
- **Nothing bounds token size.** Reject over-long input, such as an oversized `Authorization` header, before verifying, decrypting, or decoding it.
- **Secrets stay redacted.** `sign` and `encrypt` return `Redacted<string>`, the verify and decrypt functions accept a string or a `Redacted`, generated private and secret JWKs are `Redacted`, and the crypto key inside an imported key prints only its algorithm.
- **Key sets are services.** Verification by `kid` reads a [`Jwks`](#jwks) service: a fixed set from `Jwks.layerLocal`, or an HTTPS endpoint from `Jwks.layerRemote`. The remote layer fetches on first use, caches the set for `timeToLive` (10 minutes), refetches for an unknown key at most once per `cooldown` (30 seconds), and fails lookups with `KeySetUnavailable` when an expired set cannot be refreshed. It never falls back to the expired set.

## Jwk

`effect/jose/Jwk` — unstable

Import binds a key to one algorithm and needs no explicit service. A JWK schema checks data, not usability. For example, `Jwk.SecretJwk` checks `kty: "oct"` and a string `k`; `importSecret` checks canonical base64url, key length and permitted operations. `Jwk.PrivateJwk` requires two-prime RSA CRT fields for RSA. Wrap private and secret inputs in `Redacted` before import.

| Function | Input → result |
| --- | --- |
| `importPublic(jwk, algorithm)` | `PublicJwk` → `PublicKey`, for verification. Private members are rejected; decode untrusted JSON with the `Jwk.PublicJwk` schema first |
| `importPrivate(jwk, algorithm)` | `Redacted<PrivateJwk>` → `PrivateKey`, for signing; RSA keys need their CRT members |
| `importSecret(jwk, algorithm)` | `Redacted<SecretJwk>` → `SecretKey<A>` for `HS256`/`HS384`/`HS512` (at least 32, 48, or 64 bytes) or `"dir"` (exactly 32 bytes) |
| `importSpki(derOrPem, algorithm, { kid? })`, `importPkcs8(Redacted<derOrPem>, algorithm, { kid? })` | DER bytes or PEM text → `PublicKey` / `PrivateKey` |
| `exportPublic`, `exportPrivate`, `exportSpki(key, { format? })`, `exportPkcs8(key, { format? })` | back to a JWK carrying `alg`, `kid`, and `use: "sig"`, or to DER (default) or `{ format: "pem" }`; private output is `Redacted` |

An import fails with `InvalidKey` when the key's family or curve does not fit the algorithm, when its `alg`, `use`, or `key_ops` members forbid the use (`use` must be `"sig"`, or `"enc"` for `dir`; `key_ops` must include `verify` for a public key, `sign` for a private key, and both operations of a secret key: `sign` and `verify`, or `encrypt` and `decrypt` for `dir`), when an RSA modulus is shorter than 2048 bits, or when a key member is not canonical unpadded base64url. Failures on private and secret material use a fixed message and drop the backend's diagnostic.

`generateKeyPair({ algorithm, kid?, modulusLength? })` (needs `Signature`) returns `{ publicKey, privateKey }` as JWKs that both carry `alg`, `use: "sig"`, and the `kid` when one is given, with the private half redacted; RSA defaults to and requires at least 2048 bits. `generateSecret(algorithm, { kid? })` (needs `SecureRandom`) returns a redacted secret JWK of 32, 48, or 64 random bytes for HMAC and 32 for `dir`. `thumbprint(input, hash?)` computes an RFC 7638 thumbprint (SHA-256 by default, SHA-384 and SHA-512 allowed) and `thumbprintUri` its RFC 9278 URN; both need `Digest`, hash only the required members, and give a private key the same thumbprint as its public key. A secret key's thumbprint is derived from the secret, so treat it as sensitive.

```ts
import { Effect } from "effect"
import { Jwk, type Jwks } from "effect/jose"

// Rotate in a new signing key; publish only the public half.
export const rotateSigningKey = (kid: string) =>
  Effect.gen(function*() {
    const pair = yield* Jwk.generateKeyPair({ algorithm: "ES256", kid })
    const signingKey = yield* Jwk.importPrivate(pair.privateKey, "ES256")
    const fingerprint = yield* Jwk.thumbprint(pair.publicKey)
    // Serve as /.well-known/jwks.json; KeySet rejects private members.
    const document: Jwks.KeySet = { keys: [pair.publicKey] }
    return { signingKey, document, fingerprint, privateJwk: pair.privateKey }
  })
```

## Jws

`effect/jose/Jws` — unstable

Compact JSON Web Signatures over raw bytes. `Jws.sign(payload, key, header?)` returns a `Redacted<string>`. The header may set `typ`, `cty`, a `kid` (defaulting to the key's), and further JSON-valued parameters; `alg` comes from the key, and `crit` and `b64` cannot be set (a runtime attempt fails with `InvalidArgument`). `Jws.verify(token, key)` returns `{ protectedHeader, payload }`. Both require `Jws.KeyRequirements<K>`: `Mac` for an HMAC `SecretKey`, `Signature` for a `PrivateKey` or `PublicKey`.

`Jws.verifyWithKeySet(token, { algorithms })` reads the token's `alg` and `kid`, resolves a public key from the [`Jwks`](#jwks) service, and also returns the `key` it used; it requires `Jwks | Signature`. A resolved key whose algorithm differs from the token's is rejected with `AlgorithmNotAllowed`, even from a custom `Jwks` implementation.

| Failure | Reason |
| --- | --- |
| Wrong number of segments, non-canonical base64url, a header that is not a JSON object, an unsupported or malformed parameter, `alg: "none"` | `InvalidToken` |
| The token's `alg` is not the key's, is outside `algorithms`, or is HMAC through a key set | `AlgorithmNotAllowed` |
| The signature does not match | `SignatureVerificationFailed` |
| Key set lookup | `KeyNotFound`, `AmbiguousKey`, `KeySetUnavailable` |

The wire form is `protected.payload.signature`, each segment unpadded base64url. The signature covers the exact encoded `protected.payload`, not the decoded JSON or re-serialized bytes. **Signing does not encrypt the payload.** A direct key check matches `alg`, not `kid`; use a key set for selection by ID. Use `Jws` for signed bytes and [`Jwt`](#jwt) for claims.

## Jwt

`effect/jose/Jwt` — unstable

`Jwt.sign(schema, claims, key, header?)` and `Jwt.encrypt` use the supplied schema's **encoded** representation directly, not an automatic `Schema.toCodecJson` conversion. The result must be a JSON object with well-shaped registered claims. For example `Schema.NumberFromString` can encode a custom numeric field as a string, but using it for `exp` fails with `SchemaError`: the wire value of `exp` must be a finite number of seconds. Include claims you intend to issue in the schema; the signer does not add an expiry.

`Jwt.verify(schema, token, key, options?)`, `Jwt.verifyWithKeySet(schema, token, { algorithms, ...options })` and `Jwt.decrypt` validate options, authenticate, check registered claims, **then** run the application decoder. `claims` is the decoded value; `registeredClaims` is the checked subset of the raw payload, even for fields omitted by the application schema. The result also includes `protectedHeader`, plus `key` for `verifyWithKeySet` and `decrypt`.

`Jwt.JwtError` combines `JoseError` (including a failed claim policy) with `Schema.SchemaError` (application codec or invalid encoded claims). Signing and encryption add the schema's `EncodingServices` to the underlying JWS/JWE requirements; verification and decryption add `DecodingServices`. A decryption resolver adds its own errors and requirements too.

| Check | Default and rule |
| --- | --- |
| `exp` | Checked whenever present: the token is `expired` once the current second reaches `exp`, beyond `clockTolerance`. Not required unless listed in `requiredClaims` |
| `nbf` | Checked whenever present: `notYetValid` while it is later than now plus `clockTolerance` |
| `iat` | Ignored unless `maxTokenAge` is set; then it is required, fails `future` when later than now plus the tolerance, and `tooOld` when older than the maximum age |
| `iss`, `sub`, `aud` | Checked only when `issuer` (one value or a list), `subject`, or `audience` is given. A missing claim then fails `missing`; `aud`, a string or an array, must contain at least one accepted audience |
| `typ` header | Checked only when `typ` is given; compared case-insensitively, with the `application/` prefix optional, so `"at+jwt"` matches `"application/at+jwt"` |
| `jti` | Never checked beyond presence through `requiredClaims` |
| `clockTolerance` | Zero. A number is milliseconds; a negative, `NaN`, or infinite duration (here or in `maxTokenAge`) fails with `InvalidArgument` before any cryptography |
| Claim shapes | A registered claim of the wrong type, such as a string `exp`, fails `invalid` whether or not a policy reads it |

The current time comes from `Clock` in whole seconds, so `TestClock` drives expiry in tests. For access tokens, pass `requiredClaims: ["exp"]`; without it a token with no `exp` never expires.

`Jwt.decodeUnverified(token)` returns the protected header and the raw JSON claims of a signed JWT, and requires nothing. It still rejects a malformed token and an unsupported `alg` (including `none`), but it checks no signature, no time, and no claim shapes, and the claims are not schema-decoded. Use it only to choose how to verify, for example to read `iss` and pick the issuer's key set; never authorize from it.

```ts
import { Effect, Layer, Redacted, Schema } from "effect"
import { SecureRandom, Signature } from "effect/crypto"
import { FetchHttpClient } from "effect/http"
import { Jwks, Jwt } from "effect/jose"

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}) {}

const AccessClaims = Schema.Struct({
  sub: Schema.String,
  scope: Schema.optionalKey(Schema.String)
})

// Map Unauthorized to 401 in the HTTP layer. Never log the token or raw claims.
export const authenticate = (bearer: string) =>
  Jwt.verifyWithKeySet(AccessClaims, Redacted.make(bearer), {
    algorithms: ["RS256", "ES256"],
    issuer: "https://login.example.com/",
    audience: "payroll-api",
    requiredClaims: ["exp"],
    clockTolerance: "30 seconds"
  }).pipe(
    Effect.map(({ claims }) => claims),
    Effect.tapError((error) => Effect.logDebug("token rejected", error._tag)),
    Effect.mapError(() => new Unauthorized())
  )

// A fetch client that reports a redirect instead of following it.
const NoRedirectFetch = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { redirect: "manual" }))
)

export const AuthLive = Layer.mergeAll(
  Jwks.layerRemote({ url: "https://login.example.com/.well-known/jwks.json" }).pipe(
    Layer.provide(NoRedirectFetch)
  ),
  Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))
)
```

## Jwe

`effect/jose/Jwe` — unstable

Compact JSON Web Encryption with a shared key: `dir` key management and `A256GCM` content encryption. `Jwe.encrypt(plaintext, key, header?)` takes a `SecretKey<"dir">` from `Jwk.importSecret(jwk, "dir")`, draws a random 96-bit IV, and requires `Aead | SecureRandom`. `alg` and `enc` are fixed, `kid` defaults to the key's, and `crit` and `zip` are rejected. The protected header is the AEAD's additional data, so a modified header fails decryption.

`Jwe.decrypt(token, keyOrResolver)` returns `{ protectedHeader, plaintext, key }` and requires `Aead`. To rotate keys, pass a resolver `(header) => Effect<SecretKey<"dir">, E, R>` instead of a key. Its errors and requirements are added to the result. The header is **unauthenticated** until decryption succeeds; use it only for key selection, for example by `kid`. An authentication failure gives a detail-free `DecryptionFailed`. `Jwt.encrypt` adds schema-typed claims; `Jwt.decrypt` applies the same claim policy as `Jwt.verify` after authenticated decryption.

The five segments are `protected..iv.ciphertext.tag`: the encrypted-key position must be empty. The encoded header is authenticated, not secret; the 16-byte tag travels separately from the ciphertext, unlike `Aead.encrypt`. Invalid segment counts, encoding, IV or tag lengths give `InvalidToken` **before** the resolver runs. `dir` requires a pre-shared secret; public-key JWE is outside this profile.

## Jwks

`effect/jose/Jwks` — unstable

The `Jwks.Jwks` service resolves a verification key for a `Selection` of `{ algorithm, kid?, protectedHeader? }`. `Jwks.makeLocal(keySet)` and `Jwks.layerLocal(keySet)` serve a fixed set; `Jwks.makeRemote(options)` (requires `HttpClient | Scope`) and `Jwks.layerRemote(options)` (a `Layer<Jwks, JoseError, HttpClient>`) fetch one. The `Jwks.KeySet` schema accepts public JWKs, keeps keys of other families or curves without ever selecting them, and fails on a private or symmetric member anywhere in the set. A custom service built with `Jwks.Jwks.of({ resolve })` can select keys another way, for example from an extra header parameter; the `protectedHeader` it receives is unauthenticated.

**Key selection.** Decode untrusted local data with `Jwks.KeySet` first; `makeLocal` expects an already typed set, not arbitrary JSON. Candidates must match the algorithm's family and curve, allow verification under `alg`, `use` and `key_ops` when present, and match `kid` if the token specifies one. Zero matches gives `KeyNotFound`; multiple matches give `AmbiguousKey`. Issue tokens with a `kid` so an old and a new key can coexist during rotation. Successful imports are cached by JWK object and algorithm. A matching key with an invalid signature does not trigger a refresh; assign a fresh ID to a new key.

**Remote key sets.** `layerRemote` validates its options when the layer is built and fails with `InvalidArgument` for a URL that is not HTTPS or that carries credentials or a fragment, a negative or non-finite duration, a zero `timeToLive` or `timeout`, or a limit that is not a positive integer. It does not fetch until the first lookup.

| Option | Default | Behavior |
| --- | --- | --- |
| `url` | required | Take it from configuration, never from a token. Only a `200` response from exactly this URL is accepted |
| `timeToLive` | 10 minutes | How long a fetched set is used. Concurrent lookups share one request |
| `cooldown` | 30 seconds | Minimum time since the last fetch attempt before refetching for an unknown key or retrying after a failure |
| `timeout` | 5 seconds | Covers the request and reading the body |
| `maxResponseBytes` | 131072 | A larger body fails the fetch |
| `maxKeys` | 64 | Counts every key in the document, including unsupported ones |
| `filter` | none | `(jwk) => boolean` on raw object entries before decoding, with provider fields such as `x5c` still present. With a filter, non-objects are dropped without calling it. `maxKeys` counts before filtering |

A miss in a **fresh** set triggers a refresh unless the last attempt was within `cooldown`; then the miss gives `KeyNotFound`. A failed refresh gives waiting callers `KeySetUnavailable` but keeps the still-fresh set usable for known keys. With `cooldown: 0`, successive misses can trigger one fetch per token.

**Expiry** after a successful fetch triggers a new lookup even when `timeToLive` is shorter than `cooldown`. After a failed attempt with no fresh set, lookups fail fast with `KeySetUnavailable` until the cooldown ends. There is no fallback to expired keys. Closing the layer's scope interrupts an in-flight fetch; later lookups also fail with `KeySetUnavailable`.

The URL check runs on the response, so it cannot stop a client from sending the redirected request. Give the layer a client that does not follow redirects: `FetchHttpClient` follows them unless its layer is given `FetchHttpClient.RequestInit` with `{ redirect: "manual" }` (as in the [`Jwt` example](#jwt)), and a client wrapped with `HttpClient.followRedirects` follows them too.

## JoseError

`effect/jose/JoseError` — unstable

`JoseError.reason` classifies protocol, policy, key and backend failures. It is not the entire error channel of every operation: JWT codecs can also return `SchemaError`, and a custom decryption resolver can fail with its own error. Configuration, transport and import reasons carry a `description` and sometimes a `cause`; authentication failures do not include the token, plaintext or key.

| Reason | Raised when |
| --- | --- |
| `InvalidToken` | The compact serialization, protected header, or payload is malformed, or uses an unsupported parameter or algorithm |
| `InvalidKey` | Key material cannot be imported or does not fit the algorithm or operation |
| `InvalidArgument` | An option is rejected before any work: empty `algorithms`, an unusable key-set URL, an invalid duration, a forbidden header parameter |
| `AlgorithmNotAllowed` | The token's `alg` is not the key's or is outside the allow-list |
| `SignatureVerificationFailed` / `DecryptionFailed` | Authentication failed |
| `KeyNotFound` / `AmbiguousKey` | No key, or more than one key, matches the algorithm and `kid` |
| `KeySetUnavailable` | A remote key set cannot be fetched or read, is cooling down after a failed fetch, or belongs to a closed layer |
| `CryptoFailed` | The crypto backend failed for a reason other than a rejected key, such as an algorithm the provided layer does not support; carries `module`, `method`, and the `CryptoError` reason tag, never the backend's message |
| `ClaimValidationFailed` | `claim` is one of `iss`, `sub`, `aud`, `exp`, `nbf`, `iat`, `jti`, or `typ`, and `reason` is `invalid`, `missing`, `mismatch`, `expired`, `notYetValid`, `tooOld`, or `future` |

**Migration:** an unsupported signing or encryption provider can now surface as `CryptoFailed`. Handle that separately from invalid credentials. Public-key import is a distinct path: a backend rejection there is reported as `InvalidKey` and may retain the underlying cause. Do not return it to a caller.

Match reasons with `Effect.catchReason("JoseError", "ClaimValidationFailed", ...)` and narrow unknown values with `JoseError.isJoseError` / `isJoseErrorReason`. Like `CryptoError`, it is not a schema; map it at the boundary to one vague response, such as a 401 for every authentication and claim failure, because telling a client which check failed helps an attacker.
