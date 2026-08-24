// Mints a *revocation list signing* leaf under one of the sandbox CAs — the key that signs a published
// revocation list (revoked MSOs / readers / wallet units), as opposed to a Document Signer which signs
// credentials. Profiled as a plain end-entity: CA:FALSE, KeyUsage digitalSignature+cRLSign (covers both a
// COSE/JWS-signed list and a real X.509 CRL), SKI/AKI, AIA -> the CA, CRL DP. No EKU: no interoperable OID is
// defined for this role, and a wrong one is worse than none — add it here if the ecosystem profile names one.
//   node tools/gen-revocation-signer.mjs <ca-slug> <signer-slug> "<CN suffix>"
//   e.g. node tools/gen-revocation-signer.mjs attestation-ca mso-revocation-signer "MSO Revocation List Signer"
// The CA slug must have its PRIVATE key in secrets/<ca-slug>.json (registrar CA lives in registrar-be, not here).
import 'reflect-metadata';
import { Crypto } from '@peculiar/webcrypto';
import * as x509 from '@peculiar/x509';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { csprngSerial, crlDistributionPointUri, authorityInfoAccessCaIssuers } from './cert-ext.mjs';

const [caSlug, signerSlug, cnSuffix] = process.argv.slice(2);
if (!caSlug || !signerSlug || !cnSuffix) {
  console.error('usage: node tools/gen-revocation-signer.mjs <ca-slug> <signer-slug> "<CN suffix>"');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const webcrypto = new Crypto();
x509.cryptoProvider.set(webcrypto);

const scheme = JSON.parse(readFileSync(join(root, 'config/scheme.json'), 'utf8'));
const base = (scheme.siteUrl || 'https://trusted-list.vercel.app').replace(/\/$/, '');

const ca = JSON.parse(readFileSync(join(root, `secrets/${caSlug}.json`), 'utf8'));
const caCert = new x509.X509Certificate(ca.certPem);
const caKey = await webcrypto.subtle.importKey(
  'pkcs8',
  Buffer.from(ca.privateKeyPem.replace(/-----[^-]+-----|\s/g, ''), 'base64'),
  { name: 'ECDSA', namedCurve: 'P-256' },
  false,
  ['sign'],
);

const now = new Date();
const notAfter = new Date(now);
notAfter.setUTCFullYear(notAfter.getUTCFullYear() + 3); // leaf: 3y, same as the Document Signers

const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const cert = await x509.X509CertificateGenerator.create({
  serialNumber: csprngSerial(),
  subject: `CN=Hopae S.A. ${cnSuffix}, 2.5.4.97=NTRLU-B000000, O=Hopae S.A., C=LU`,
  issuer: caCert.subject,
  notBefore: new Date(now.getTime() - 24 * 60 * 60 * 1000),
  notAfter,
  publicKey: keys.publicKey,
  signingKey: caKey,
  signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
  extensions: [
    new x509.BasicConstraintsExtension(false, undefined, true), // CA:FALSE
    new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.cRLSign, true),
    await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    await x509.AuthorityKeyIdentifierExtension.create(caCert),
    authorityInfoAccessCaIssuers(`${base}/tl/${caSlug}.pem`),
    crlDistributionPointUri(`${base}/crl/${signerSlug}.crl`),
  ],
});

const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
const privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
const certPem = cert.toString('pem') + '\n';

mkdirSync(join(root, 'secrets'), { recursive: true });
writeFileSync(
  join(root, `secrets/${signerSlug}.json`),
  JSON.stringify({ privateKeyPem, certPem, caCertPem: ca.certPem }, null, 2),
);

console.log(`wrote secrets/${signerSlug}.json`);
console.log('leaf  :', cert.subjectName.toString());
console.log('issuer:', caCert.subjectName.toString(), '| valid', now.toISOString().slice(0, 10), '→', notAfter.toISOString().slice(0, 10));
process.stdout.write(certPem);
