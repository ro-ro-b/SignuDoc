# Security

Report security issues using [private vulnerability reporting](https://github.com/ro-ro-b/SignuDoc/security/advisories/new). Include the affected revision and the configuration needed to understand the issue. Use fictional files and redact credentials and personal data.

Keep Docker's local ports bound to loopback. The local inbox contains guest links and sign-in codes sent by SignuDoc. A shared installation needs HTTPS, private durable storage and authenticated mail delivery.

## Verifying a release

Use the source tag, dependency lockfile and attached provenance when available. The [release workflow](.github/workflows/release-artifacts.yml) generates a CycloneDX inventory and source archive for published releases. Upstream notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
