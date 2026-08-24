# Photo ID interop — trusted-list upload set

Temporary staging folder (not referenced by any build). Everything here is a **public** certificate; the
private keys stay in `ecosystem/trusted-list/secrets/` (gitignored) or in the deployed services.

## Portal slot → file

| Portal certificate type | File | Suggested "Certificate name" |
| --- | --- | --- |
| IACA Certificate | `01-iaca-issuer.pem` | `Hopae S.A. Attestation Issuer CA` |
| IACA Certificate (2nd) | `01b-iaca-pid-issuer.pem` | `Hopae S.A. PID Issuer CA` |
| Reader CA Certificate | `02-reader-ca.pem` *or* `02b-…` — decide, see below | `Hopae S.A. Registrar CA` |
| Wallet Provider CA Certificate | `03-wallet-provider-ca.pem` | `Hopae S.A. EUDI Wallet Provider CA` |
| MSO Revocation List Signing Certificate | `04-mso-revocation-list-signing.pem` | `Hopae S.A. PID Document Signer` |
| Reader Revocation List Signing | — | not available (registrar CA key is not held here) |
| Wallet Revocation List Signing | — | not available (WP CA key is not held here) |

```
01-iaca-issuer.pem                  09:88:7A:02:94:7A:A9:DC:3C:EC:0F:D8:1F:4A:7E:02:99:02:01:F1:C1:55:8D:08:A6:66:51:62:3F:6A:6F:19
01b-iaca-pid-issuer.pem             81:7F:2E:2F:60:29:9B:4D:F4:58:64:1D:73:E6:53:81:61:0F:F3:C8:A2:27:C5:59:57:11:BD:C0:88:EB:F5:E9
02-reader-ca.pem                    0F:13:8B:93:44:3B:0B:6D:DA:73:E3:A1:91:4C:0E:3B:7D:02:46:9E:70:D9:D0:2D:7C:83:93:4C:A4:46:6D:10
02b-reader-leaf-eudi-ref-lu.pem     A5:9E:6E:D0:B9:E5:44:E1:15:A2:45:C0:18:04:1E:8B:AB:68:3A:8D:04:4D:F0:7A:97:A8:98:88:DA:DC:F6:7D
03-wallet-provider-ca.pem           13:35:A2:AD:D6:56:0F:37:93:C5:BC:59:F0:87:9B:93:4A:03:60:77:DB:4C:D5:FC:C8:0C:E1:FD:DB:11:FA:E7
04-mso-revocation-list-signing.pem  0D:B7:4A:D7:A6:61:C7:50:15:D5:68:AF:0E:5B:EF:B7:A4:88:8A:22:70:E6:D5:AB:48:CA:E5:EB:6D:78:79:FD
```

## Issuer side

**`01-iaca-issuer.pem`** — `CN=Hopae S.A. Attestation Issuer CA (mDL), C=LU`, 2026-07-11 → 2036-07-12, ISO/IEC
18013-5 Annex B Table B.1 IACA profile. **The one that matters for Photo ID**: `org.iso.23220.photoid.1` is
issued with `signer: 'mdl'` (`ecosystem/issuer-be/src/vci/credential-configs.ts:257`), so its MSO is signed by
`CN=Hopae S.A. mDL Document Signer` (EKU `1.0.18013.5.1.2` critical, → 2027-10-13), which chains here.

**`01b-iaca-pid-issuer.pem`** — `CN=Hopae S.A. PID Issuer CA`. Needed for two reasons: our PID as mdoc
(`eu.europa.ec.eudi.pid.1`) chains here, **and** the revocation list signer below does too.

## MSO revocation — it already exists, under the PID DSC

There is no dedicated revocation-signing key in the issuer, but the mechanism is live:

- every mdoc MSO carries `status.statusList = {idx, uri}` — the IETF Token Status List reference in the ISO/IEC
  18013-5 MSO `status` field (`ecosystem/issuer-be/src/credentials/mdoc.service.ts:54-56`)
- the list at that URI is served as `application/statuslist+jwt` from `GET /status-lists/1`
  (`status-list.controller.ts`), rebuilt from the DB on every request, with an admin `POST /status-lists/revoke`
- it is signed **with the PID Document Signer, carrying `x5c`** — `statusListToken()` calls `issuerJwt.sign(…)`
  without a `signerType`, and `IssuerJwtService` defaults to `getSigner('pid')`
  (`src/jwt/issuer-jwt.service.ts:22,34`)

So `04-mso-revocation-list-signing.pem` is `CN=Hopae S.A. PID Document Signer` (→ 2029-07-12), the actual
signer today. **That is why `01b` has to be uploaded too** — otherwise the revocation list signer chains to an
anchor the portal does not know, even though the Photo ID it revokes chains to `01`.

Alternative, if you would rather have a purpose-built key than reuse the PID DSC:
`optional/mso-revocation-signer-dedicated.pem` — `CN=Hopae S.A. MSO Revocation List Signer`, minted 2026-08-24
under `01-iaca-issuer.pem` by `ecosystem/trusted-list/tools/gen-revocation-signer.mjs` (key at
`secrets/mso-revocation-signer.json`). It keeps everything under the Photo ID IACA, but it needs
`IssuerJwtService` to sign the status list token with it plus a deploy, and its KU/EKU profile is a guess
(`digitalSignature + cRLSign`, no EKU — no interoperable OID is defined for this role). Unused as it stands.

## Reader side — one decision to make

**`02-reader-ca.pem`** — `CN=Hopae S.A. Registrar CA`, → 2028-07-11. Ours; issues the WRPACs the verifier signs
OpenID4VP request objects and mdoc `readerAuth` with. Gap: the live leaf
(`optional/reader-leaf-current-wrpac.pem`) is an ETSI TS 119 411-8 profile with **no
`extendedKeyUsage = 1.0.18013.5.1.6`**, which ISO/IEC 18013-5 Annex B.1.7 requires. Add it in
`registrar-be/src/modules/crypto/openssl.service.ts:399-403` and re-issue before reader-side tests.

**`02b-reader-leaf-eudi-ref-lu.pem`** — `CN=Hopae, serialNumber=B301833, O=Hopae S.A., C=LU`, SAN
`DNS:api.dev.hopae.app` + `email:contact@hopae.com`, **EKU `1.0.18013.5.1.6` present**, KU digitalSignature,
2026-02-27 → 2028-02-27. This is the cert `research-eudi-module` signs OpenID4VP requests with in dev
(`x509_san_dns` / `x509_hash`, `openid4vp.service.ts:626-634`). Copied from
`../research-eudi-module/certs/api.dev.hopae.app/cert.pem`.

Its issuer is **`CN=PID Issuer CA 02, O=EUDI Wallet Reference Implementation, C=LU`** — the EU reference
implementation's CA, CRL at `preprod.pki.eudiw.dev/crl/pid_CA_LU_02.crl`. We do not hold that CA cert (the
preprod PKI serves the CRL but 404s on `/ca/pid_CA_LU_02.{pem,der,crt}`), and registering it as Hopae's Reader
CA would trust every certificate that CA issues to anyone. So:

- if the portal accepts a **leaf** as the reader trust anchor → upload `02b` and be done
- if it insists on a **CA** → either fetch `pid_CA_LU_02` from the EUDI PKI portal and accept the broad trust
  scope, or upload `02` and re-issue our own WRPAC with the mdocReaderAuth EKU

## Known gaps

1. **Every CRL distribution point in these certs 404s.** `https://trusted-list.vercel.app/crl/*.crl` is
   advertised but never published (`public/` carries only `tl/`), and the WRPAC's
   `https://dev.api.hopae.com/registrar/status-management/crl` has no controller behind it in registrar-be —
   `crlHostPath` is built in `openssl.service.ts:85` but nothing routes it. A validator that fetches the CRL DP
   fails closed.
2. `03`'s serial is `01` (not CSPRNG) with no issuerAltName/CRL DP — fine under ETSI, possibly rejected by an
   ISO-style profile checker.
3. `01`'s CN says "(mDL)" — legal, but reads oddly on a Photo ID trusted list.

## Not included

`../research-eudi-module/certs/issuer/` (`Hopae Issuer CA`, C=KR → `oid4vci-dev.hopae.com`) — a separate KR dev
issuer PKI, unrelated to the ecosystem issuer. Out of scope per the event set.
