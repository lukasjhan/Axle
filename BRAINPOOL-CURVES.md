# Brainpool curves — a trust-chain gap across the three stacks

Research record, 2026-08-29. **No code was changed for this note.** It documents a real interop failure
found against the Geneva 2026 mdoc interop issuer, what was measured, and what the options cost.

## The finding

ISO/IEC 18013-5 Annex B permits an IACA key on a Brainpool curve (RFC 5639) as well as on the NIST curves.
The Geneva 2026 interop issuer uses one. The Node verifier accepts credentials issued under it; **the Kotlin
and Swift SDKs cannot**, because neither platform's crypto backend implements the curve.

Nothing is wrong with the certificates, and nothing is wrong with the Trusted List registration. The gap is
entirely on the verifying side.

```
CN = IACA Certificate Default Issuer Geneva 2026, C = CH, O = Aptitude, OU = Certificate Authority
key      brainpoolP256r1 (OID 1.3.36.3.3.2.8.1.1.7) · valid 2026-06-11 → 2046-06-11
SHA-256  5B:49:90:9F:F2:37:52:2E:C4:52:0C:C8:BD:6A:F9:1E:9B:3F:10:19:48:EC:8F:E2:F1:7F:B9:55:1E:73:D6:7F
```

## How it surfaced

The Android demo wallet, acting as an ISO 18013-5 **reader**, read an mDL from another phone over BLE and
reported it unverified:

```
Reader: org.iso.18013.5.1.mDL UNVERIFIED
  — chain does not validate to a trust anchor: signature check failed
```

The reader was not missing the anchor. It had loaded 50 issuer anchors including the Geneva IACA
(`files/trust/issuer/015.der`), fetched from the deployed Trusted List. It found the anchor and then could
not check the signature under it.

## Measured results

Same two certificates (the Geneva IACA and the DS certificate taken from a live `DeviceResponse`
`issuerAuth` x5chain) against each stack:

| Stack | Backend | `ds.verify(iacaPub)` |
| --- | --- | --- |
| `ecosystem/verifier-be` (Node 24.14.0) | OpenSSL 3.5.5 | **OK** |
| Kotlin SDK (JVM 21 / Android) | SunEC / Conscrypt | **FAILED** |
| Kotlin SDK + Bouncy Castle 1.82 | BC | **OK** |
| Swift SDK (iOS) | swift-crypto / swift-certificates | no backend for the curve (source read, not run) |

The JVM failure, in full:

```
IACA key alg=EC fieldSize=256
IACA sigAlg=SHA256withECDSA   DS sigAlg=SHA256withECDSA
ds.verify(iacaPub) FAILED
  → SignatureException: Curve not supported: brainpoolP256r1 (1.3.36.3.3.2.8.1.1.7)
brainpoolP256r1 supported by SunEC
```

That last line is not a contradiction, it is the shape of the problem: `AlgorithmParameters` still resolves
the curve **name**, while the EC implementation refuses the **operation**. Since JDK 16 SunEC's native
implementation covers only P-256/384/521. Android's Conscrypt is BoringSSL-backed and BoringSSL dropped
Brainpool outright.

Node succeeds for the same reason it always did — `node:crypto` is OpenSSL, and OpenSSL implements the whole
family (`src/trust/trusted-list.service.ts:3`):

```
IACA key : ec {"namedCurve":"brainpoolP256r1"}
DS   key : ec {"namedCurve":"prime256v1"}
ds.verify(iacaPub)   : OK
ds.checkIssued(iaca) : true
```

## Only one link fails

Worth being precise, because it narrows the fix considerably:

```
IACA (brainpoolP256r1) ──signs──▶ DS (P-256) ──signs──▶ MSO
        ↑ only this link fails            ↑ verifies today
```

The Geneva **DS certificate is P-256**. The mdoc's own issuer signature (DS key over the MSO) verifies fine —
confirmed independently with `openssl dgst -verify` over the reconstructed COSE `Sig_structure`
(`Verified OK`). What cannot be checked is the single chain link from the anchor to the DS.

So a fix does not need to replace the X.509 stack. It needs one signature verification that the platform
cannot perform.

## Two separate defects, only one of them the cause

**1. The cause — no Brainpool backend.** `X509ChainValidator` delegates to platform JCA PKIX
(`kotlin/trust/…/X509ChainValidator.kt:55,66`):

```kotlin
private val cf = CertificateFactory.getInstance("X.509")
CertPathValidator.getInstance("PKIX").validate(certPath, params)
```

**2. A separate latent bug — silent curve mis-mapping.** `X509Support.ecPublicKey`
(`kotlin/trust/…/X509Support.kt:30-33`) picks the curve by **coordinate size alone**:

```kotlin
val size = (pub.params.curve.field.fieldSize + 7) / 8
val curve = when (size) {
    32 -> EcCurve.P256; 48 -> EcCurve.P384; 66 -> EcCurve.P521
    else -> throw TrustException("unsupported curve size $size")
}
```

`brainpoolP256r1` is a 256-bit field, so it becomes 32 bytes and is relabelled **P-256** — a different curve
with different domain parameters. It is not on the path that produced the failure above, but a key handed
through this function is silently claimed to be something it is not, which is worse than refusing it.

The Swift port already does the right thing here (`swift/Sources/Trust/X509Support.swift:30-49`): it tries
P256/P384/P521 in turn and then `throw TrustError("unsupported EC curve")`. Same situation, honest failure.

## Option A — Bouncy Castle on the Kotlin side

Verified to work:

```
BC ds.verify(iacaPub)  = OK
BC PKIX chain validate = OK
```

**Cost, measured with clean builds of the demo app** (incremental builds report a much larger delta because
the packager leaves dead space in the APK — that number is not real):

| | APK |
| --- | --- |
| baseline | 65,619,364 B (62.6 MB) |
| `+ org.bouncycastle:bcprov-jdk18on:1.82` | 71,550,327 B (68.2 MB) |
| **delta** | **+5,930,963 B (+5.66 MB, +9.0%)** |

Breakdown: dex +4.6 MB compressed, resources +1.3 MB. Of those resources, 1.2 MB is
`org/bouncycastle/pqc/crypto/picnic/lowmcL{1,3,5}.bin.properties` — post-quantum tables nothing here uses.
R8 would strip most of it, but this project keeps R8 **off in both build types**
(`demo/app/build.gradle.kts:46,48`, "wallet uses reflection (CBOR/JOSE); keep R8 off for this test build"),
so the jar ships nearly whole.

Touch points, if pursued:

1. dependency on `kotlin/trust`
2. `X509ChainValidator.kt:55,66` — `CertificateFactory` and `CertPathValidator` must both come from BC
3. `X509Support.kt:20` — anchors are parsed here; chain and anchors must not come from different providers

**Android pitfall:** `Security.addProvider(BouncyCastleProvider())` is silently ignored on Android, which
pre-registers its own stripped provider under the name `BC`. The usual workaround (remove and re-add) changes
crypto for the whole process. Passing the provider instance to `getInstance(algorithm, provider)` avoids the
name entirely — that is what the verification above did.

## Option B — iOS

There is no equivalent of "add one dependency" here.

**swift-certificates cannot be extended.** Its public-key backing is a closed five-case enum
(`CertificatePublicKey.swift:220-224` in 1.19.3), with zero occurrences of `brainpool` in the file:

```swift
case p256(Crypto.P256.Signing.PublicKey)
case p384(Crypto.P384.Signing.PublicKey)
case p521(Crypto.P521.Signing.PublicKey)
case rsa(_CryptoExtras._RSA.Signing.PublicKey)
case ed25519(Curve25519.Signing.PublicKey)
```

`CustomPrivateKey.swift` looks like an extension point but is **signing-only** — the protocol requires
`var publicKey: Certificate.PublicKey`, i.e. the same closed enum. There is no custom public-key hook for
verification. Short of forking, the `Verifier` cannot be taught the curve.

**Candidate: SwiftECC** — [github.com/leif-ibsen/SwiftECC](https://github.com/leif-ibsen/SwiftECC), MIT, 5.5.0

| | |
| --- | --- |
| Brainpool | `BP160r1 … BP256r1 … BP512t1`, the whole family (`Sources/SwiftECC/Curve.swift`) |
| Verify | `ECPublicKey.verify(signature:msg:)` |
| Key parsing | `init(der:)` / `init(pem:)` over SubjectPublicKeyInfo |
| Platforms | macOS 10.15+, **iOS 13+**, watchOS 8+ |
| Dependencies | BigInt / ASN1 / Digest — all pure Swift, same author |

Two reservations. Last push was **2025-04-11**, so maintenance needs checking. And it is a pure-Swift
BigInt-based implementation entering a verification path: signature verification handles only public data, so
timing exposure is far lower than for signing, but the choice deserves an explicit decision rather than a
default.

Ruled out: CryptoKit and Security (NIST only, no Apple roadmap for Brainpool); swift-nio-ssl (BoringSSL,
curve removed); BlueECC, EllipticCurveKeyPair, swift-secp256k1 (NIST/secp256k1 only); bundling OpenSSL into
iOS (possible, but not comparable in cost to one Android dependency).

## A shape that fits both platforms

Because only the anchor→DS link fails, neither stack needs its X.509 machinery replaced. When the chain
validator meets an anchor on an unsupported curve it could:

1. let the existing validator check the rest of the chain and all RFC 5280 policy (validity, EKU, basic
   constraints) as it does today,
2. verify that one signature with the fallback implementation — BC on Kotlin, SwiftECC on Swift.

This would also reduce the Kotlin cost below the measured 5.66 MB, since only the signature primitive is
needed rather than the full provider. **The design needs review before it is adopted**: a link verified
outside the validator must not end up bypassing the policy checks the validator applies.

## Verified vs not

Verified by running it:

- the Android reader failure, on-device
- the JVM failure and its exact exception, desktop JDK 21
- the Node/OpenSSL success, Node 24.14.0
- the Bouncy Castle success, BC 1.82
- the APK size delta, clean builds both sides
- the mdoc's own issuer signature verifying under the P-256 DS key

Read from source, **not run**:

- everything about the Swift side. No Swift toolchain on this machine
- that Conscrypt and swift-certificates fail at *parse* time rather than verify time. Desktop JDK parsed the
  certificate and failed only at verification; the Android reader's error suggests the same, but neither was
  confirmed directly
- SwiftECC's behaviour on these specific certificates

The highest-value next step is running SwiftECC against this exact IACA/DS pair on macOS. Nothing else about
option B can be decided without it.

## Reproducing

The IACA is published on the Trusted List as
`ecosystem/trusted-list/config/certs/sandbox-test/geneva-2026-test-iaca.pem`. The DS certificate is the first
element of `issuerAuth`'s x5chain (COSE header 33) in any Geneva-issued mDL `DeviceResponse`.

```sh
# OpenSSL — succeeds
openssl verify -CAfile geneva-2026-test-iaca.pem geneva-ds.pem

# Node — succeeds
node -e 'const{X509Certificate}=require("node:crypto"),f=require("fs");
  const i=new X509Certificate(f.readFileSync("geneva-2026-test-iaca.pem"));
  console.log(new X509Certificate(f.readFileSync("geneva-ds.der")).verify(i.publicKey))'

# JVM — SignatureException: Curve not supported
# (load both certs via CertificateFactory, then ds.verify(iaca.getPublicKey()))
```
